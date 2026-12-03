#!/usr/bin/env python3
"""Generate and reopen small document fixtures with the ARM64 Python stack."""
import argparse
import json
from pathlib import Path
import platform

from docx import Document
from lxml import etree
from openpyxl import Workbook, load_workbook
from PIL import Image
from pptx import Presentation
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfbase.pdfmetrics import registerFont
from reportlab.pdfgen.canvas import Canvas


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    output = parser.parse_args().output
    output.mkdir()
    label = '鸿蒙原生工具验证'
    assert etree.fromstring('<test/>').tag == 'test'

    Image.new('RGB', (16, 16), 'navy').save(output / 'image.png')
    with Image.open(output / 'image.png') as image:
        assert image.size == (16, 16)

    document = Document()
    document.add_paragraph(label)
    document.save(output / 'word.docx')
    assert Document(output / 'word.docx').paragraphs[0].text == label

    workbook = Workbook()
    workbook.active['A1'] = label
    workbook.save(output / 'excel.xlsx')
    checked = load_workbook(output / 'excel.xlsx', read_only=True)
    try:
        assert checked.active['A1'].value == label
    finally:
        checked.close()

    slides = Presentation()
    slide = slides.slides.add_slide(slides.slide_layouts[0])
    slide.shapes.title.text = label
    slides.save(output / 'slides.pptx')
    assert Presentation(output / 'slides.pptx').slides[0].shapes.title.text == label

    registerFont(UnicodeCIDFont('STSong-Light'))
    pdf = Canvas(str(output / 'report.pdf'))
    pdf.setFont('STSong-Light', 18)
    pdf.drawString(72, 720, label)
    pdf.save()
    assert (output / 'report.pdf').read_bytes().startswith(b'%PDF-')
    print(json.dumps({'arch': platform.machine(), 'files': sorted(path.name for path in output.iterdir())}))


if __name__ == '__main__':
    main()
