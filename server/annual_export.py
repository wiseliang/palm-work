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
from docx.oxml import OxmlElement
from docx.opc.constants import RELATIONSHIP_TYPE
from urllib.parse import urlparse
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


def external_url(value):
    if not value:
        return None
    url = urlparse(value)
    return value if url.scheme == 'https' and url.hostname and not url.username and not url.password else None


def put_link(paragraph, text, url):
    url = external_url(url)
    if not url:
        return
    link = OxmlElement('w:hyperlink')
    link.set(qn('r:id'), paragraph.part.relate_to(url, RELATIONSHIP_TYPE.HYPERLINK, is_external=True))
    run = OxmlElement('w:r')
    run_style = OxmlElement('w:rPr')
    named = OxmlElement('w:rStyle')
    named.set(qn('w:val'), 'Hyperlink')
    run_style.append(named)
    run.append(run_style)
    label = OxmlElement('w:t')
    label.text = plain(text)
    run.append(label)
    link.append(run)
    paragraph._p.append(link)


def write_package(directory, year, records, fetch=None, light=False):
    book = Workbook()
    ledger = book.active
    ledger.title = '年度台账'
    ledger.append(['序号', '工作日期', '项目', '事项', '成果说明', '附件数', '工作簿入口' if light else '附件位置（解压后）'])
    appendix = book.create_sheet('附件清单')
    appendix.append(['事项序号', '事项', '原文件名', '大小（字节）', '代表照片', '原件入口' if light else '原件位置或链接', '清单状态'])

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
            external = record.get('externalLinks', [])
            work_link = external_url(record.get('link'))
            linked_count = sum(item.get('status') == '上次核对可见' for item in external)
            ledger.append([number, record['occurred'], label, title, outcome, len(files) + linked_count,
                           (work_link or '') if light else (folder if files else '')])
            if (light and work_link) or (not light and files):
                path_cell = ledger.cell(ledger.max_row, 7)
                path_cell.hyperlink = work_link if light else folder + '/'
                path_cell.style = 'Hyperlink'
            if light and record.get('coverCache') and embedded < 100 and put_photo(doc, Path(record['coverCache'])):
                embedded += 1
                doc.add_paragraph(f'图 {number:03d}  {title}', style='Caption')
            for index, file in enumerate(files, 1):
                old_name = plain(file['name'])
                original_folder = file.get('folder', '')
                path_label = plain(original_folder) + '/' + old_name if original_folder else old_name
                subfolders = ''.join(filename(part) + '/' for part in original_folder.split('/') if part)
                destination = f"{folder}/{subfolders}{index:02d}-{filename(Path(old_name).stem)}{file['ext']}"
                source = directory / 'files' / file['id']
                featured = file['id'] == record['representative']
                if light:
                    appendix.append([number, title, path_label, file['size'], '是' if featured else '', work_link or '',
                                     '从工作簿资料页打开'])
                    if work_link:
                        cell = appendix.cell(appendix.max_row, 6)
                        cell.hyperlink = work_link
                        cell.style = 'Hyperlink'
                    continue
                remote = file.get('storage') == 'feishu' and fetch is not None
                if remote and not fetch(file['id']):
                    continue
                bundle.write(source, destination)
                appendix.append([number, title, path_label, file['size'], '是' if featured else '', destination])
                link = appendix.cell(appendix.max_row, 6)
                link.hyperlink = destination
                link.style = 'Hyperlink'
                if featured:
                    if embedded < 100 and put_photo(doc, source):
                        embedded += 1
                        doc.add_paragraph(f'图 {number:03d}  {title}', style='Caption')
                    else:
                        doc.add_paragraph(f'代表照片见原始附件：{old_name}', style='Caption')
                if remote:
                    source.unlink()
            for item in external:
                url = external_url(item.get('url'))
                appendix.append([number, title, plain(item.get('name', '')), item.get('size'), '', url or '',
                                 plain(item.get('status', ''))])
                if url:
                    cell = appendix.cell(appendix.max_row, 6)
                    cell.hyperlink = url
                    cell.style = 'Hyperlink'
            if external:
                entries = [item for item in external if item.get('status') in ('目录入口', '待核对')] or external
                for item in entries[:3]:
                    put_link(doc.add_paragraph(), plain(item.get('name', '打开飞书资料')), item.get('url'))
                doc.add_paragraph(f'飞书关联件数按上次核对计算，共 {linked_count} 份。文件与访问权限以飞书为准。')
            if files:
                doc.add_paragraph(f'工作簿附件 {len(files)} 份，详见 Excel 附件清单。')
                if light:
                    put_link(doc.add_paragraph(), '打开工作簿资料', work_link)
        for sheet, widths in ((ledger, [10, 15, 23, 36, 55, 10, 55]), (appendix, [13, 36, 36, 16, 13, 62, 22])):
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
        instructions = ('轻量包提供 Word、Excel、已缓存的代表照片和附件链接。打开链接使用工作簿或飞书账号的现行权限。\n'
                        if light else '完整解压后打开 Excel。相对路径对应包内工作簿附件，关联的个人飞书原件以链接呈现。\n')
        bundle.writestr('使用说明.txt', instructions + '年度归属以工作发生日期为准。成果说明来自录入记录。\n')


def write_record_package(directory, record, fetch):
    summary = [
        plain(record['title']), '', '工作日期  ' + plain(record['occurred']),
        '项目  ' + (plain(record['project']) or '待整理'), '',
        '成果说明', plain(record['outcome']) or '暂无成果说明'
    ]
    with ZipFile(directory / 'annual.zip', 'w', compression=ZIP_STORED, allowZip64=True) as bundle:
        bundle.writestr('资料说明.txt', '\n'.join(summary) + '\n')
        external = record.get('externalLinks', [])
        if external:
            links = ['关联的飞书原件需在飞书中打开。', '']
            for item in external:
                url = external_url(item.get('url'))
                if url:
                    links.extend([plain(item.get('name', '')), plain(item.get('status', '')), url, ''])
            bundle.writestr('飞书原件链接.txt', '\n'.join(links))
        entries = set()
        for file in record['files']:
            parts = [filename(part) for part in file.get('folder', '').split('/') if part]
            prefix = '/'.join(['原始附件', *parts]) + '/'
            stem = filename(Path(file['name']).stem)
            ext = file['ext']
            destination = prefix + stem + ext
            duplicate = 2
            while destination.casefold() in entries:
                destination = f'{prefix}{stem} ({duplicate}){ext}'
                duplicate += 1
            entries.add(destination.casefold())
            remote = file.get('storage') == 'feishu'
            if remote and not fetch(file['id']):
                continue
            source = directory / 'files' / file['id']
            bundle.write(source, destination)
            if remote:
                source.unlink()


if __name__ == '__main__':
    fetch_mode = '--fetch' in sys.argv[2:]
    data = json.loads(sys.stdin.readline()) if fetch_mode else json.load(sys.stdin)

    def request_source(identifier):
        print(identifier, flush=True)
        return sys.stdin.readline().strip() == 'ok'

    if '--record' in sys.argv[2:]:
        write_record_package(Path(sys.argv[1]),data['records'][0],request_source)
    else:
        write_package(Path(sys.argv[1]),data['year'],data['records'],request_source if fetch_mode else None,light='--light' in sys.argv[2:])
