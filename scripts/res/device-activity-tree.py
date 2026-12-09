"""Read only the native View Hierarchy of the focused Android activity.

Activity.dump() is independent of accessibility idle. View.toString() positions
are parent-relative, not screen coordinates. Never invent bounds or labels.
"""
import re
import sys
import xml.etree.ElementTree as ET


def activity_tree(package, activity):
    def qualified(name):
        return package + name if name.startswith('.') else name

    root = ET.Element('hierarchy')
    stack = []
    section = None
    selected = False
    user = None
    matches = sections = count = size = 0
    for raw in sys.stdin.buffer:
        size += len(raw)
        if size > 8 * 1024 * 1024:
            raise ValueError
        line = raw.decode('utf-8', errors='replace').rstrip()
        text = line.lstrip()
        indent = len(line) - len(text)
        if text.startswith('TASK '):
            uid = re.search(r'\buserId=(\d+)\b', text)
            user = uid.group(1) if uid else None
            selected, section = False, None
        elif text.startswith('ACTIVITY '):
            entry = re.match(r'ACTIVITY ([\w.]+)/([\w.$]+) \S+ pid=\d+\b', text)
            selected = bool(user == '0' and entry and entry[1] == package and qualified(entry[2]) == qualified(activity))
            matches += int(selected)
            section = None
        elif selected and text == 'View Hierarchy:':
            sections += 1
            section = indent
            stack = []
        elif section is not None and text:
            if indent <= section:
                section = None
                continue
            # Framework View.toString(), and DecorView's abbreviated form. Ignore
            # custom diagnostic text rather than treating it as a label or ID.
            view = re.match(r'^([A-Za-z_$][\w.$]*)(?:\{[0-9a-fA-F]+\s|@[0-9a-fA-F]+\[)', text)
            if not view:
                continue
            while stack and stack[-1][0] >= indent:
                stack.pop()
            parent = stack[-1][1] if stack else root
            attrs = {'package': package, 'class': view[1]}
            rid = re.search(r'\b#\w+ ([\w.]+:id/[\w]+)\b', text)
            if rid:
                attrs['resource-id'] = rid[1]
            stack.append((indent, ET.SubElement(parent, 'node', attrs)))
            count += 1
            if count > 10000 or len(stack) > 128:
                raise ValueError
    if matches != 1 or sections != 1 or len(root) != 1:
        raise ValueError
    return root
