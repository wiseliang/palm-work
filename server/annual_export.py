"""Generate an editable annual report and an offline index with original files."""
import io
import json
import re
import sys
import warnings
from pathlib import Path
from zipfile import ZIP_STORED, ZipFile

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.shared import Inches, Pt
from docx.oxml.ns import qn
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment
from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 24_000_000
warnings.simplefilter('error', Image.DecompressionBombWarning)


def plain(value):
    return re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]', '', str(value))


def filename(value):
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f\x7f]', '_', plain(value)).strip(' .')
    return name[:65] or '未分类'


def put_photo(doc, source):
    try:
        with Image.open(source, formats=['JPEG', 'PNG', 'GIF', 'WEBP']) as original:
            image = ImageOps.exif_transpose(original)
            image.thumbnail((1100, 850))
            stream = io.BytesIO()
            image.convert('RGB').save(stream, format='JPEG', quality=77, optimize=True)
        stream.seek(0)
        doc.add_picture(stream, width=Inches(4.6))
        doc.paragraphs[-1].alignment = WD_ALIGN_PARAGRAPH.CENTER
        return True
    except (OSError, ValueError, Image.DecompressionBombError, Image.DecompressionBombWarning):
        return False


def write_package(directory, year, records):
    book = Workbook()
    ledger = book.active
    ledger.title = '年度台账'
    ledger.append(['序号', '工作日期', '项目', '事项', '成果说明', '附件数', '附件位置（解压后）'])
    appendix = book.create_sheet('附件清单')
    appendix.append(['事项序号', '事项', '原文件名', '大小（字节）', '代表照片', '原件位置（解压后）'])

    doc = Document()
    for style_name in ('Normal', 'Title', 'Heading 1', 'Heading 2', 'Caption'):
        style = doc.styles[style_name]
        fonts = style.element.get_or_add_rPr().rFonts
        if fonts is None:
            style.font.name = 'Calibri'
            fonts = style.element.rPr.rFonts
        fonts.set(qn('w:eastAsia'), '微软雅黑')
    doc.styles['Normal'].font.size = Pt(11)
    doc.add_heading(year + '年度工作总结', 0)
    doc.add_paragraph(f'共收录 {len(records)} 项工作，按项目和工作发生日期整理。')
    project = None
    embedded = 0
    with ZipFile(directory / 'annual.zip', 'w', compression=ZIP_STORED, allowZip64=True) as bundle:
        for number, record in enumerate(records, 1):
            label = plain(record['project']) or '待整理'
            if label != project:
                project = label
                doc.add_heading(project, level=1)
            title = plain(record['title'])
            outcome = plain(record['outcome'])
            doc.add_heading(f'{number:03d}  {title}', level=2)
            doc.add_paragraph(record['occurred'])
            if outcome:
                doc.add_paragraph(outcome)
            folder = f'原始附件/{filename(label)}/{number:03d}-{filename(title)}'
            files = record['files']
            ledger.append([number, record['occurred'], label, title, outcome, len(files), folder if files else ''])
            if files:
                path_cell = ledger.cell(ledger.max_row, 7)
                path_cell.hyperlink = folder + '/'
                path_cell.style = 'Hyperlink'
            for index, file in enumerate(files, 1):
                old_name = plain(file['name'])
                destination = f"{folder}/{index:02d}-{filename(Path(old_name).stem)}{file['ext']}"
                source = directory / 'files' / file['id']
                bundle.write(source, destination)
                featured = file['id'] == record['representative']
                appendix.append([number, title, old_name, file['size'], '是' if featured else '', destination])
                link = appendix.cell(appendix.max_row, 6)
                link.hyperlink = destination
                link.style = 'Hyperlink'
                if featured:
                    if embedded < 100 and put_photo(doc, source):
                        embedded += 1
                        doc.add_paragraph(f'图 {number:03d}  {title}', style='Caption')
                    else:
                        doc.add_paragraph(f'代表照片见原始附件：{old_name}', style='Caption')
            if files:
                doc.add_paragraph(f'原始附件 {len(files)} 份，详见 Excel 附件清单。')
        for sheet, widths in ((ledger, [10, 15, 23, 36, 55, 10, 55]), (appendix, [13, 36, 36, 16, 13, 62])):
            sheet.freeze_panes = 'A2'
            sheet.auto_filter.ref = sheet.dimensions
            for index, width in enumerate(widths, 1):
                sheet.column_dimensions[sheet.cell(1, index).column_letter].width = width
            for row in sheet.iter_rows():
                for cell in row:
                    if isinstance(cell.value, str):
                        cell.data_type = 's'
                    if cell.row == 1:
                        cell.font = Font(bold=True, color='FFFFFF')
                        cell.fill = PatternFill('solid', fgColor='255FAD')
                    else:
                        cell.alignment = Alignment(vertical='top', wrap_text=True)
        book.save(directory / 'ledger.xlsx')
        doc.save(directory / 'summary.docx')
        bundle.write(directory / 'summary.docx', year + '年度工作总结.docx')
        bundle.write(directory / 'ledger.xlsx', year + '年度工作台账.xlsx')
        bundle.writestr('使用说明.txt', '先完整解压，再打开 Excel 台账。附件清单中的相对路径对应包内原件。\n'
                         'Word 按项目整理记录，最多嵌入 100 张代表照片。其余照片仍保存在原始附件目录中。\n'
                         '年度归属以工作发生日期为准。成果说明来自录入记录。\n')


if __name__ == '__main__':
    data = json.load(sys.stdin)
    write_package(Path(sys.argv[1]), data['year'], data['records'])
