"""Extract a short text preview from the first section of an Office document."""
import json
import sys
from xml.etree import ElementTree
from zipfile import ZipFile

MAIN = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
DRAWING = "{http://schemas.openxmlformats.org/drawingml/2006/main}"


def preview(source, extension):
    if extension == ".docx":
        member, paragraphs, text = "word/document.xml", MAIN + "p", MAIN + "t"
    elif extension == ".pptx":
        member, paragraphs, text = "ppt/slides/slide1.xml", DRAWING + "p", DRAWING + "t"
    else:
        return []
    with ZipFile(source) as document:
        if document.getinfo(member).file_size > 2 * 1024 * 1024:
            return []
        content = document.read(member)
    if b"<!ENTITY" in content or b"<!DOCTYPE" in content:
        return []
    root = ElementTree.fromstring(content)
    result = []
    remaining = 4500
    for paragraph in root.iter(paragraphs):
        line = "".join(item.text or "" for item in paragraph.iter(text)).strip()[:remaining]
        if line:
            result.append(line)
            remaining -= len(line)
        if remaining <= 0 or len(result) == 24:
            break
    return result


if __name__ == "__main__":
    print(json.dumps(preview(sys.argv[1], sys.argv[2]), ensure_ascii=False))
