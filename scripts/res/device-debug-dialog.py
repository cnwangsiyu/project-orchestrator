"""Parse one UIAutomator hierarchy without retaining unrelated screen text."""

import json
import re
import sys
import xml.etree.ElementTree as ET


def read_dump():
    data = sys.stdin.buffer.read(8 * 1024 * 1024 + 1)
    if len(data) > 8 * 1024 * 1024 or b'<!' in data:
        raise ValueError
    end = data.find(b'</hierarchy>')
    if end == -1:
        raise ValueError
    end += len(b'</hierarchy>')
    if not re.fullmatch(rb'(?:UI (?:hierchary|hierarchy) dumped to: /dev/tty)?', data[end:].strip()):
        raise ValueError
    root = ET.fromstring(data[:end].strip())
    if root.tag != 'hierarchy' or not len(root) or any(n.tag != 'node' for n in root.iter() if n is not root):
        raise ValueError
    return root


def bounds(node):
    match = re.fullmatch(r'\[(\d{1,5}),(\d{1,5})\]\[(\d{1,5}),(\d{1,5})\]', node.get('bounds', ''))
    if match:
        x1, y1, x2, y2 = map(int, match.groups())
        if x1 < x2 and y1 < y2:
            return x1, y1, x2, y2
    return None


def inspect(root, package):
    marker = re.compile(r'ErrCode|Sandbox', re.I)
    ignore_confirmation = re.compile(r'\bare\s+you\s+sure\s+you\s+want\s+to\s+ignore\s+it\b', re.I)
    panels = {'parentPanel', 'alertDialog', 'dialog', 'dialog_container'}
    title_ids = {'alertTitle', 'dialog_title', 'title'}
    button_labels = {'CREATE A GROUP', 'GET IT', 'IGNORE ONE TIME', 'IGNORE FOREVER'}
    proof = {}
    parents = {child: node for node in root.iter() for child in node}
    def ancestors(node):
        while node in parents:
            node = parents[node]
            yield node

    def is_panel(node):
        return node.get('resource-id', '').split('/')[-1] in panels or node.get('class', '').endswith('Dialog')

    def foreign_nodes(panel):
        return any(n.get('package') not in ('', None, package) for n in panel.iter('node'))

    def same_app(node):
        return node.get('package') == package and node.get('password') != 'true'

    def is_heading(node):
        return (node.get('resource-id', '').split('/')[-1] in title_ids
                and not node.get('class', '').endswith(('Button', 'EditText')) and marker.search(node.get('text', '')))

    def panel_for(node):
        return next((n for n in ancestors(node) if is_panel(n)), None)

    def tap_center(button, panel):
        box, panel_box = bounds(button), bounds(panel)
        if not (box and panel_box and button.get('enabled') == button.get('clickable') == 'true'):
            return None
        x1, y1, x2, y2 = box
        x, y = (x1 + x2) // 2, (y1 + y2) // 2
        enclosing = set(ancestors(button))
        if (panel_box[0] <= x1 < x < x2 <= panel_box[2] and panel_box[1] <= y1 < y < y2 <= panel_box[3]) and not any(
            other is not button and other not in enclosing and (other_box := bounds(other))
            and other_box[0] <= x < other_box[2] and other_box[1] <= y < other_box[3]
            for other in root.iter('node') if other.get('clickable') == 'true'
        ):
            return [x, y]
        return None

    headings = [n for n in root.iter('node') if is_heading(n)]
    titles = {n for n in headings if same_app(n)}
    confirmations = {n for n in root.iter('node') if ignore_confirmation.search(n.get('text', ''))}
    confirm_buttons = [n for n in root.iter('node') if n.get('text') == 'Confirm']
    for n in confirmations:
        if same_app(n):
            proof[n] = '[ignore confirmation prompt]'
    foreign_dialog = any(n.get('package') not in ('', None, package) for n in root.iter('node')
                         if is_heading(n) or is_panel(n) or n in confirmations)
    foreign_dialog |= any(foreign_nodes(panel) for n in confirmations
                          if (panel := panel_for(n)) is not None)
    targets = set()
    owned_panels = set()
    for heading in titles:
        value = heading.get('text', '')
        proof[heading] = value if re.fullmatch(r'ErrCode:\s*\d+\s+Sandbox-AG Control', value, re.I) else '[debug title]'
        panel = panel_for(heading)
        if panel is None:
            continue
        if not same_app(panel) or foreign_nodes(panel):
            foreign_dialog = True
            continue
        owned_panels.add(panel)
        for n in panel.iter('node'):
            if not same_app(n) or not n.get('class', '').endswith('Button'):
                continue
            if panel_for(n) is not panel:
                continue
            text = n.get('text', '')
            label = text.upper() if text.isascii() else ''
            if label in button_labels:
                proof[n] = label
                if label == 'IGNORE FOREVER':
                    targets.add(n)

    center = None
    owned_dialog = not foreign_dialog and len(titles) == len(owned_panels) == 1
    if owned_dialog and not confirmations and len(targets) == 1:
        button, = targets
        selected_panel, = owned_panels
        center = tap_center(button, selected_panel)

    confirmation_center = None
    if not foreign_dialog and len(confirmations) == len(confirm_buttons) == 1:
        prompt, = confirmations
        button, = confirm_buttons
        panel = panel_for(prompt)
        if (panel is not None and same_app(panel) and same_app(prompt) and same_app(button)
                and 'Are you sure you want to ignore it' in prompt.get('text', '')
                and not prompt.get('class', '').endswith(('Button', 'EditText'))
                and button.get('class', '').endswith('Button') and panel_for(button) is panel):
            proof[button] = 'Confirm'
            confirmation_center = tap_center(button, panel)

    state = {'titlePresent': bool(headings), 'ownedDialog': owned_dialog, 'foreignDialog': foreign_dialog,
             'ownedRoot': len(root) > 0 and all(n.get('package') == package for n in root),
             'confirmationPresent': bool(confirmations), 'confirmButtonPresent': bool(confirm_buttons),
             'center': center, 'confirmationCenter': confirmation_center}
    # Drop unrelated text, content descriptions, IDs and other user-derived fields.
    for n in root.iter('node'):
        structural = {field: n.get(field, '') for field in ('package', 'class', 'bounds', 'enabled', 'clickable')}
        n.attrib.clear()
        n.attrib.update(structural)
        if n in proof:
            n.set('text', proof[n])
    state['dump'] = ET.tostring(root, encoding='unicode')
    return state


def post_install_marker(root, package):
    # This path reports a fixed label only. Do not return text, hierarchy or tap data.
    titles = {
        'google play protect': 'PLAY_PROTECT', 'play protect': 'PLAY_PROTECT',
        'blocked by play protect': 'PLAY_PROTECT', 'app updated': 'APP_UPDATED',
    }
    markers = {
        titles.get(n.get('text', '').strip().lower())
        for top in root if top.get('package') == package
        for n in top.iter('node') if n.get('package') == package
        and n.get('resource-id', '').split('/')[-1] in {'alertTitle', 'dialog_title', 'title'}
    } - {None}
    return next(iter(markers)) if len(markers) == 1 else ''


def permission_message(root, package):
    # UIAutomator's default dump is the active window. Accept exactly one
    # controller root and return only its permission prompt (not labels or XML).
    if len(root) != 1 or root[0].get('package') != package:
        return None
    nodes = list(root[0].iter('node'))
    if any(n.get('package') not in ('', None, package) for n in nodes):
        return None
    namespaces = {package, 'com.android.permissioncontroller', 'com.google.android.permissioncontroller'}
    ids = {f'{p}:id/permission_message' for p in namespaces}
    messages = [' '.join(n.get('text', '').split()) for n in nodes if n.get('package') == package
                and n.get('resource-id') in ids and n.get('class') == 'android.widget.TextView'
                and n.get('password') != 'true']
    if len(messages) == 1 and 0 < len(messages[0]) <= 300 and messages[0].isprintable():
        return messages[0]
    return None


try:
    root = read_dump()
    package = sys.argv[1]
    if sys.argv[2:] == ['post-install']:
        print(post_install_marker(root, package))
    elif sys.argv[2:] == ['runtime-permission']:
        if message := permission_message(root, package):
            print(json.dumps(message))
    else:
        print(json.dumps(inspect(root, package)))
except (ET.ParseError, ValueError, RecursionError):
    print('invalid UIAutomator hierarchy', file=sys.stderr)
    sys.exit(42)
