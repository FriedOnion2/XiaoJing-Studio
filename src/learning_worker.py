"""Offline tools. The caller supplies a private temporary working directory."""
import json
import sys
from pathlib import Path

data = json.load(sys.stdin)
mode = sys.argv[1]

if mode == 'graph':
    from graphify.build import build_from_json
    import networkx as nx
    import hashlib

    def key(label):
        return hashlib.sha256(label.strip().casefold().encode()).hexdigest()[:24]

    nodes, edges = {}, []
    for row in data['records']:
        for label in (row['subject'], row['object']):
            nodes[key(label)] = dict(id=key(label), label=label, file_type='document', source_file='notes.json')
        edges.append(dict(source=key(row['subject']), target=key(row['object']),
                          relation=row['relation'], confidence='INFERRED' if row['inferred'] else 'EXTRACTED',
                          source_file='notes.json'))
    g = build_from_json(dict(nodes=list(nodes.values()), edges=edges), directed=True)
    hits = {n for n in g if data['query'].casefold() in nodes[n]['label'].casefold()}
    local = g.to_undirected()
    near = {v for n in hits for v in nx.single_source_shortest_path_length(local, n, cutoff=2)}
    matches = [r for r in data['records'] if key(r['subject']) in near and key(r['object']) in near]
    matches.reverse()
    matches.sort(key=lambda r: not (key(r['subject']) in hits or key(r['object']) in hits))
    print(json.dumps(dict(nodes=len(g), edges=g.number_of_edges(), related=matches[:10])))
elif mode == 'drawing':
    from cli_anything.drawio.core import project, session, shapes, connectors
    import html
    doc = session.Session()
    project.new_project(doc, width=940, height=1000)
    last = None
    for i, label in enumerate(data['items']):
        cell = shapes.add_shape(doc, x=220, y=30+i*95, width=500, height=60, label=html.escape(label))
        if last:
            connectors.add_connector(doc, last, cell['id'])
        last = cell['id']
    project.save_project(doc, str(Path('map.drawio').resolve()))
    print(json.dumps(dict(shapes=i+1)))
elif mode == 'film':
    from PIL import Image, ImageFont, ImageDraw, ImageOps
    for i, label in enumerate(data['items']):
        image = Image.new('RGB', (1280,720), ['#112c38','#174740','#342f4c'][i%3])
        frame = Path(f'photo{i}.png')
        if frame.exists():
            Image.MAX_IMAGE_PIXELS = 18000000
            with Image.open(frame, formats=['PNG','JPEG','WEBP']) as photo:
                image = ImageOps.fit(photo.convert('RGB'), image.size)
        pen = ImageDraw.Draw(image, 'RGBA')
        pen.rectangle((0,500,1280,720), fill=(5,18,25,210))
        font = None
        for fp in ('C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/simhei.ttf'):
            if Path(fp).exists():
                font = ImageFont.truetype(fp, 42)
                break
        if font is None:
            font = ImageFont.load_default()
        pen.text((65,50), f'{i+1:02}  /  {len(data["items"]):02}', font=font, fill='#a9eacf')
        for j in range(0,len(label),25):
            pen.text((65,527+j//25*56),label[j:j+25],font=font,fill='white')
        image.save(f'{i}.png')
    import os
    import subprocess
    sys.path.insert(0, data.get('openmontageDir') or 'F:/skill-lab/sources/openmontage')
    from tools.video.video_stitch import VideoStitch
    if data.get('bin'):
        os.environ['PATH'] = data['bin'] + os.pathsep + os.environ['PATH']
    clips = []
    for j in range(len(data['items'])):
        clip = str(Path(f'shot{j}.mp4').resolve())
        subprocess.run(['ffmpeg','-loglevel','error','-loop','1','-i',f'{j}.png','-t','3',
                        '-vf','fps=24,fade=t=in:d=0.3,fade=t=out:st=2.7:d=0.3',
                        '-pix_fmt','yuv420p','-c:v','libx264','-threads','2','-an',clip],check=True)
        clips.append(clip)
    result = VideoStitch().execute(dict(operation='stitch',clips=clips,transition='cut',
                                         output_path=str(Path('out.mp4').resolve())))
    if not result.success:
        raise RuntimeError(result.error)
    print(json.dumps(dict(frames=len(clips))))
