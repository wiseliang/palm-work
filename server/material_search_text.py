"""Extract bounded searchable text without retaining a copy of the original."""
import json
from functools import lru_cache
import io
import os
from pathlib import Path
import re
import subprocess
import sys
from xml.etree import ElementTree
from zipfile import ZipFile

from PIL import Image, ImageOps

from material_excerpt import DRAWING, MAIN

TEXT_LIMIT = 120_000
PDF_PAGES = 60
XML_LIMIT = 2 * 1024 * 1024
OCR_PAGES = 6
OCR_EDGE = 1800
IMAGE_FORMATS = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
HAN = r"[\u3400-\u4dbf\u4e00-\u9fff]"
Image.MAX_IMAGE_PIXELS = 30_000_000


def xml(document, name):
    if document.getinfo(name).file_size > XML_LIMIT:
        raise ValueError("XML exceeds extraction limit")
    content = document.read(name)
    if b"<!ENTITY" in content or b"<!DOCTYPE" in content:
        raise ValueError("unexpected XML declaration")
    return ElementTree.fromstring(content)


def paragraphs(root, namespace):
    for paragraph in root.iter(namespace + "p"):
        yield "".join(text.text or "" for text in paragraph.iter(namespace + "t"))


@lru_cache(maxsize=1)
def handwriting_engine(directory):
    from rapidocr import LangDet, ModelType, OCRVersion, RapidOCR

    models = Path(directory)
    detector = models / "ch_PP-OCRv5_det_mobile.onnx"
    recognizer = models / "ch_PP-OCRv5_rec_mobile.onnx"
    orientation = models / "ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx"
    if not all(model.is_file() for model in (detector, recognizer, orientation)):
        raise FileNotFoundError("Required OCR models are unavailable")
    return RapidOCR(params={
        "Global.max_side_len": OCR_EDGE,
        "EngineConfig.onnxruntime.intra_op_num_threads": 1,
        "EngineConfig.onnxruntime.inter_op_num_threads": 1,
        "Det.ocr_version": OCRVersion.PPOCRV5,
        "Det.lang_type": LangDet.MULTI,
        "Det.model_type": ModelType.MOBILE,
        "Det.model_path": str(detector),
        "Cls.ocr_version": OCRVersion.PPOCRV5,
        "Cls.model_type": ModelType.MOBILE,
        "Cls.model_path": str(orientation),
        "Rec.ocr_version": OCRVersion.PPOCRV5,
        "Rec.model_type": ModelType.MOBILE,
        "Rec.model_path": str(recognizer),
    })


def recognize(image):
    if os.environ.get("PALM_WORK_OCR_MODELS"):
        engine = handwriting_engine(os.environ["PALM_WORK_OCR_MODELS"])
        with Image.open(image) as raster:
            single_line = raster.width >= raster.height * 7
        result = engine(str(image), use_det=not single_line, use_cls=not single_line)
        return "\n".join(result.txts or ())

    with subprocess.Popen(
        ["/usr/bin/tesseract", str(image), "stdout", "-l", "chi_sim+eng", "--psm", "11"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env={**os.environ, "OMP_THREAD_LIMIT": "1"},
    ) as process:
        try:
            output, _ = process.communicate(timeout=8)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()
            return ""
    return output.decode("utf-8", errors="replace") if process.returncode == 0 else ""


def scan_page(source, page, directory):
    raster = directory / "ocr-page"
    try:
        subprocess.run(
            ["/usr/bin/pdftoppm", "-singlefile", "-f", str(page), "-l", str(page),
             "-scale-to", str(OCR_EDGE), "-png", source, str(raster)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=4,
        )
    except (subprocess.TimeoutExpired, subprocess.CalledProcessError):
        return ""
    image = raster.with_suffix(".png")
    try:
        return recognize(image)
    finally:
        image.unlink(missing_ok=True)


def scan_image(source, directory):
    raster = directory / "ocr-photo.png"
    with Image.open(source) as image:
        if image.width * image.height > Image.MAX_IMAGE_PIXELS:
            return ""
        image = ImageOps.exif_transpose(image)
        image.thumbnail((OCR_EDGE, OCR_EDGE))
        image.convert("RGB").save(raster)
    return recognize(raster)


def sections(source, extension, directory):
    if extension == ".pdf":
        args = ["/usr/bin/pdftotext", "-f", "1", "-l", str(PDF_PAGES), "-enc", "UTF-8", source, "-"]
        with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as process:
            output = process.stdout.read(TEXT_LIMIT * 4)
            if len(output) == TEXT_LIMIT * 4:
                process.terminate()
            elif process.wait() != 0:
                raise ValueError("cannot extract PDF text")
        pages = output.decode("utf-8", errors="ignore").split("\f")
        if pages and not pages[-1].strip():
            pages.pop()
        used = 0
        for number, text in enumerate(pages, 1):
            if text.strip():
                yield number, text, "text"
            elif used < OCR_PAGES:
                used += 1
                yield number, scan_page(source, number, directory), "ocr"
    elif extension in IMAGE_FORMATS:
        yield 0, scan_image(source, directory), "ocr"
    elif extension in [".txt", ".csv"]:
        with open(source, "rb") as document:
            text = document.read(TEXT_LIMIT * 4)
        try:
            text = text.decode("utf-8-sig")
        except UnicodeDecodeError:
            text = text.decode("gb18030", errors="replace")
        yield 0, text, "text"
    else:
        with ZipFile(source) as document:
            if extension == ".docx":
                yield 0, "\n".join(paragraphs(xml(document, "word/document.xml"), MAIN)), "text"
            elif extension == ".pptx":
                presentation = xml(document, "ppt/presentation.xml")
                relations = xml(document, "ppt/_rels/presentation.xml.rels")
                relationship = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
                namespace = "{http://schemas.openxmlformats.org/presentationml/2006/main}"
                listing = presentation.find(namespace + "sldIdLst")
                if listing is None:
                    return
                targets = {item.get("Id"): item.get("Target", "") for item in relations}
                for index, slide in enumerate(list(listing)[:PDF_PAGES], 1):
                    target = targets.get(slide.get(relationship), "")
                    match = re.fullmatch(r"(?:/ppt/)?(slides/slide\d+\.xml)", target)
                    if match:
                        yield index, "\n".join(paragraphs(xml(document, "ppt/" + match[1]), DRAWING)), "text"


def searchable(source, extension, directory):
    result = []
    remaining = TEXT_LIMIT
    for section, text, origin in sections(source, extension, directory):
        display = "\n".join(line.strip() for line in text.splitlines()).strip()[:remaining]
        text = " ".join(display.split())
        if origin == "ocr":
            text = re.sub(r"(?<=" + HAN + r") (?=" + HAN + r")", "", text)
        text = text[:remaining]
        if text:
            result.append([section, text, origin, display])
            remaining -= len(display)
        if not remaining:
            break
    return result


def word_document(filename):
    from docx import Document
    from docx.shared import Pt

    data = json.loads(Path(filename).read_text(encoding="utf-8"))
    doc = Document()
    doc.styles["Normal"].font.size = Pt(11)
    def xml_text(value):
        return re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]", "", value)
    doc.add_heading(xml_text(data["title"]), 0)
    doc.add_paragraph(xml_text(data["text"]))
    output = io.BytesIO()
    doc.save(output)
    sys.stdout.buffer.write(output.getvalue())


if __name__ == "__main__" and sys.argv[1] == "--docx":
    word_document(sys.argv[2])
elif __name__ == "__main__":
    print(json.dumps(searchable(sys.argv[1], sys.argv[2], Path(sys.argv[3])), ensure_ascii=False))
