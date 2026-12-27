"""Rebuild the six-page offline sample. Requires ReportLab."""
from reportlab.pdfgen.canvas import Canvas
from reportlab.lib.colors import HexColor

c = Canvas('apps/desktop/public/alpine.pdf', pagesize=(480,640), invariant=True)
c.setTitle("Alpine Journal")
c.setAuthor("FolioKite")
def fill(color):
    c.setFillColor(HexColor('#'+color))
def label(x,y,txt,size,font='Helvetica'):
    c.setFont(font,size)
    c.drawString(x,y,txt)
def landscape(n):
    fill(['FFAC69','FDB279','F78B63'][n%3])
    c.circle(355-25*(n%3),286,59,fill=1,stroke=0)
    for i,color in enumerate(['B7DCCD','73B4A3','388778','16584F','0C423F']):
        fill(color)
        p=c.beginPath()
        p.moveTo(0,0)
        for j in range(13):
            p.lineTo(j*40,260-i*48+((j*37+i*53+n*71)%99))
        p.lineTo(480,0)
        p.close()
        c.drawPath(p,fill=1,stroke=0)
    for x in range(0,485,11):
        h=34+(x*43+n*31)%82
        p=c.beginPath()
        p.moveTo(x-16,0)
        p.lineTo(x,h)
        p.lineTo(x+16,0)
        c.drawPath(p,fill=1,stroke=0)
entries=[
('Alpine Journal','Notes from the high country',''),
('First light','An early start','The valley was still in shadow when we left. On the ridge, a thin band of sunlight marked the first turn in the trail.'),
('The ascent','Above the tree line','The last few pines gave way to open grass. A pair of swifts followed the slope, tracing the wind above our heads.'),
('Still water','A lakeside pause','We stopped at a little tarn. Across the shallows, a second mountain hung upside down in the blue.'),
('The summit','A longer view','From the top we could see where the trail began. The whole morning fit into a single bend in the valley.'),
('Homeward','The evening path','By evening the stones had turned gold. We packed the last of the bread and followed the stream back to the village.')]
for n,(title,subtitle,body) in enumerate(entries):
    fill('EAF6EC' if not n else 'FBF7EC')
    c.rect(0,0,480,640,fill=1,stroke=0)
    fill('164E43')
    label(35,590,'F O L I O K I T E     /     F I E L D   N O T E S',9,'Helvetica-Bold')
    label(426,590,'0'+str(n+1),10,'Helvetica-Bold')
    c.setStrokeColor(HexColor('#97C0AA'))
    c.line(35,573,445,573)
    label(33,495,title,57 if n else 63,'Times-Bold')
    label(35,460,subtitle,20,'Times-Italic')
    if body:
        from reportlab.lib.utils import simpleSplit
        for i,line in enumerate(simpleSplit(body,'Helvetica',13,398)):
            label(35,421-i*19,line,13)
    landscape(n)
    c.showPage()
c.save()
