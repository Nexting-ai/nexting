#!/usr/bin/env python3
"""Generate the shared UI glyph subset from the pinned official lucide-static SVGs."""
import argparse, json
from pathlib import Path
import xml.etree.ElementTree as ET

NAMES = '''archive arrow-down arrow-down-to-line arrow-left arrow-right arrow-up audio-lines bell book-open bookmark bot bug calendar camera check chevron-down chevron-left chevron-right chevron-up chevrons-up-down circle-alert circle-check circle-help circle-stop circle-slash circle-x clock clipboard cloud code columns-2 computer copy corner-down-right credit-card download ellipsis eraser expand external-link eye eye-off file file-diff file-plus file-text filter folder folder-open folder-plus gauge git-branch git-commit-horizontal globe grip-vertical hand history hourglass image info keyboard laptop layout-grid link list list-checks list-end lock lock-open log-out maximize menu message-circle message-square message-square-plus mic minimize minus monitor monitor-smartphone mouse-pointer-click network paperclip panel-left panel-right panel-right-dashed pause pencil pin pin-off play plus power refresh-cw rotate-cw rows-2 save search send settings share shield shield-check sliders-horizontal smartphone smartphone-nfc sparkles square square-pen stethoscope tablet terminal thumbs-down thumbs-up trash-2 undo-2 upload user-round video volume-2 volume-x wifi-off wrap-text wrench x zoom-in zoom-out'''.split()

def typescript_name(name):
    return name if name.isascii() and name.isidentifier() else json.dumps(name)


def typescript_icons(icons):
    """Keep generated TypeScript byte-stable, including trailing commas."""
    lines = ['{']
    for name, nodes in icons.items():
        lines.append(f'  {typescript_name(name)}: [')
        for tag, attrs in nodes:
            lines.extend(['    [', f'      {json.dumps(tag)},', '      {'])
            for key, value in attrs.items():
                lines.append(f'        {typescript_name(key)}: {json.dumps(value, ensure_ascii=False)},')
            lines.extend(['      },', '    ],'])
        lines.append('  ],')
    lines.append('}')
    return '\n'.join(lines)


def generate(source, output):
    icons = {}
    for name in NAMES:
        svg = ET.parse(source / (name + '.svg')).getroot()
        if svg.attrib.get('viewBox') != '0 0 24 24':
            raise ValueError(f'Unexpected view box in {name}')
        nodes=[]
        for child in svg:
            tag=child.tag.split('}')[-1]
            if tag not in {'path','rect','circle','ellipse','line','polyline','polygon'}:
                raise ValueError(f'Unexpected element in {name}: {tag}')
            attrs={}
            for key,value in child.attrib.items():
                if key.lower().startswith('on') or key.lower() in {'href','style'} or '}' in key:
                    raise ValueError(f'Unexpected attribute in {name}: {key}')
                parts=key.split('-'); attrs[parts[0]+''.join(p.title() for p in parts[1:])]=value
            nodes.append([tag,attrs])
        icons[name]=nodes
    output.write_text('// Generated from lucide-static 0.576.0; see shared/lucide/LICENSE and source.json.\n// Regenerate with scripts/ui-icons/desktop-generate-icons.py; do not redraw paths.\nexport const lucideIcons = '+typescript_icons(icons)+' as const;\nexport type LucideName = keyof typeof lucideIcons;\n')

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--source',type=Path,required=True);p.add_argument('--output',type=Path,default=Path('shared/lucide/icons.ts'));a=p.parse_args();generate(a.source,a.output)
