"""Parse one UIAutomator hierarchy without retaining unrelated screen text."""

import json
import re
from pathlib import Path
from runpy import run_path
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


def transfer_permission_controls(nodes, package, selection, message, result):
    name = re.escape(selection['name'])
    # GrantPermissionsActivity and the permission message ID are verified by
    # the caller. Only these permission groups and actual controller buttons
    # can use a cross-project approval.
    if not re.fullmatch(r'Allow (?:[“"]' + name + r'[”"]|' + name + r') to (?:'
                        r'take pictures and record video|record audio|send you notifications|'
                        r'access photos and videos on this device|access photos, videos, music, and audio on this device)\?',
                        message, re.I):
        return result
    allow = ('permission_allow_button', 'permission_allow_foreground_only_button', 'permission_allow_one_time_button')
    deny = 'permission_deny_button'
    grant_labels = ('allow', 'allow all', 'allow full access', 'while using the app', 'while using this app', 'only this time')
    deny_labels = ("don't allow", 'don’t allow')
    namespaces = {package, 'com.android.permissioncontroller', 'com.google.android.permissioncontroller'}
    requested = selection.get('button')
    for control in (*allow, deny) if requested else allow:
        ids = {f'{p}:id/{control}' for p in namespaces}
        labels = deny_labels if control == deny else grant_labels
        matches = [(label, bounds(n)) for n in nodes if n.get('package') == package
                   and n.get('resource-id') in ids and n.get('class') == 'android.widget.Button'
                   and n.get('enabled') == 'true' and n.get('clickable') == 'true' and bounds(n)
                   and (label := n.get('text', '')).casefold() in labels and (not requested or label == requested)]
        if len(matches) > 1:
            return result
        if matches:
            (button, (x1, y1, x2, y2)), = matches
            return dict(result, button=button, point=[(x1+x2)//2, (y1+y2)//2])
    return result


def test_modal(root, package, selection, *, controller=False):
    if len(root) != 1 or root[0].get('package') != package:
        return {'blocked': 'unverified-prompt-owner'}
    nodes = list(root[0].iter('node'))
    panels = {'parentPanel', 'alertDialog', 'dialog', 'dialog_container'}
    def modal_candidate(node):
        if node.get('visible-to-user') == 'false':
            return False
        if node.get('class', '').endswith('Dialog'):
            return True
        if node.get('resource-id', '').rsplit('/', 1)[-1] not in panels:
            return False
        # Apps keep empty overlay containers in their ordinary screen tree.
        # A panel name alone does not prove a visible prompt. Explicit Dialog
        # classes still qualify when their content needs screenshot readback.
        return any(child is not node and child.get('visible-to-user') != 'false'
                   for child in node.iter('node')) or any(node.get(attr, '').strip()
                   for attr in ('text', 'content-desc', 'hint'))
    candidates = [n for n in nodes if modal_candidate(n)]
    nested = {child for candidate in candidates for child in candidate.iter('node') if child is not candidate}
    outer = [n for n in candidates if n not in nested]
    if len(outer) > 1:
        return {'blocked': 'ambiguous-modal'}
    if not controller and not outer:
        return {'none': True}
    if outer:
        nodes = list(outer[0].iter('node'))
    if any(n.get('package') not in ('', None, package) for n in nodes):
        return {'blocked': 'unverified-prompt-owner'}
    if any(editable(n) for n in nodes):
        return {'blocked': 'editable-prompt'}
    controls = [n for n in nodes if n.get('enabled') == n.get('clickable') == 'true' and bounds(n)
                and n.get('class', '').endswith('Button') and n.get('visible-to-user') != 'false']
    labels = [n.get('text') or n.get('content-desc', '') for n in controls]
    lines = list(dict.fromkeys(n.get('text') for n in nodes if n not in controls and n.get('text')
                               and n.get('visible-to-user') != 'false'))
    policy = (globals() if 'test_prompt_block' in globals()
              else run_path(str(Path(__file__).with_name('device-wda-alerts.py'))))
    fallback = selection.get('fallback') and not controller
    if fallback:
        # Screen-reader descriptions can contain the warning omitted from text.
        extra = [n.get(attr) for n in nodes if n.get('visible-to-user') != 'false'
                 for attr in ('content-desc', 'hint') if n.get(attr)]
        if blocked := android_prompt_block(policy, [*lines, *extra], labels):
            return {'blocked': blocked}
    if sum(map(len, lines + labels)) > 4000 or not lines and not fallback:
        return {'blocked': 'unverified-prompt-text'}
    title, *body = lines or ['']
    blocked = policy['test_prompt_block'](title, body, labels)
    if blocked:
        return {'blocked': blocked}
    if controller and policy['foreign_permission_title'](title, selection['name']):
        return {'blocked': 'unverified-prompt-owner'}
    result = dict(kind='test-prompt', text='\n'.join(lines), buttons=labels)
    if fallback:
        panel = outer[0]
        box = bounds(panel)
        result['modal'] = {'id': panel.get('resource-id', ''), 'class': panel.get('class', ''), 'bounds': box}
        roles = ('button2',) if policy['promo_prompt'](title, body) else ('button1', 'button2')
        for role in roles:
            matches = [n for n in controls if n.get('resource-id') in (f'android:id/{role}', f'{package}:id/{role}')]
            if len(matches) == 1 and box:
                x1, y1, x2, y2 = bounds(matches[0])
                if box[0] <= x1 < x2 <= box[2] and box[1] <= y1 < y2 <= box[3]:
                    result['byId'] = {'button': role, 'point': [(x1+x2)//2, (y1+y2)//2]}
                    break
    button = (android_prompt_button(policy, title, body, labels) if fallback
              else policy['test_prompt_button'](title, body, labels, selection.get('button')))
    if not button:
        return dict(result, blocked='unverified-prompt-control')
    x1, y1, x2, y2 = bounds(controls[labels.index(button)])
    return dict(result, button=button, point=[(x1+x2)//2, (y1+y2)//2])


def android_prompt_block(policy, lines, labels):
    if denied := policy['test_prompt_block']('', lines, labels):
        return denied
    if re.search(r'password|passcode|verification code|sign[ -]?in|log[ -]?in|密码|口令|验证码|登录',
                 '\n'.join((*lines, *labels)), re.I):
        return 'credential-entry'
    return None


def android_prompt_button(policy, title, body, labels):
    if choice := policy['test_prompt_button'](title, body, labels):
        return choice
    defer = ('Later', 'Dismiss', 'Cancel', 'Skip', 'No Thanks', '取消', '跳过')
    proceed = ('Confirm', 'Got it', 'Open', '确认', '打开')
    for choice in (() if policy['promo_prompt'](title, body) else proceed) + defer:
        matches = [label for label in labels if label.strip().casefold() == choice.casefold()]
        if matches:
            return matches[0] if len(matches) == 1 else None
    return None


def permission_controls(root, package, selection):
    message = permission_message(root, package)
    fallback = selection.get('testPrompt') and not selection.get('dismiss') and not selection.get('transferPermission')
    if not message:
        return test_modal(root, package, selection, controller=True) if fallback else {}
    nodes = list(root[0].iter('node'))
    choices = [(n.get('text') or n.get('content-desc'), bounds(n)) for n in nodes
               if n.get('enabled') == 'true' and n.get('clickable') == 'true' and bounds(n)]
    buttons = [label for label, _ in choices if label]
    result = dict(text=message, buttons=buttons)
    if selection.get('transferPermission'):
        return transfer_permission_controls(nodes, package, selection, message, result)
    if fallback:
        policy = (globals() if 'test_prompt_block' in globals()
              else run_path(str(Path(__file__).with_name('device-wda-alerts.py'))))
        if blocked := policy['test_prompt_block'](message, (), buttons):
            return {'blocked': blocked}
    # The permission controller, not the app, supplies this interpolated title.
    name = re.escape(selection['name'])
    if not re.search(r'^(?:(?:Allow|Choose whether to allow)\s+[“"]?' + name + r'[”"]?\s+to\b'
                     r'|(?:是否)?允许[“"]?' + name + r'[”"]?)', message, re.I):
        named = re.match(r'^(?:(?:Allow|Choose whether to allow)\s+.+?\s+to\b|(?:是否)?允许[“"])', message, re.I)
        return test_modal(root, package, selection, controller=True) if fallback and not named else result
    if re.search(r'passcode|password|payment|purchase|erase|install.{0,40}profile|software update|trust this computer|apple id|密码|付款|支付|抹掉|描述文件|软件更新', message + ' ' + ' '.join(buttons), re.I):
        return result
    precise = [n for n in nodes if n.get('resource-id', '').endswith(':id/permission_location_accuracy_radio_fine')
               and n.get('checked') == 'false' and n.get('enabled') == 'true' and bounds(n)]
    ranked = ['Change to allow all the time', 'Allow all the time', 'Always allow', 'Allow full access', 'Allow all', 'While using the app',
              'While using this app', 'Allow', 'OK', '始终允许', '允许完全访问', '仅在使用该应用时允许', '允许', '确定', 'Only this time']
    if precise and not selection.get('button') and not selection.get('dismiss'):
        if len(precise) != 1:
            return result
        button, box = 'Precise', bounds(precise[0])
    else:
        priorities = [selection['button']] if selection.get('button') else ["Don’t allow", "Don't allow", '不允许'] if selection.get('dismiss') else ranked
        for label in priorities:
            matches = [(button, box) for button, box in choices if button and button.casefold() == label.casefold()]
            if matches:
                if len(matches) != 1:
                    return result
                button, box = matches[0]
                break
        else:
            return test_modal(root, package, selection, controller=True) if fallback else result
    x1, y1, x2, y2 = box
    return dict(result, button=button, point=[(x1+x2)//2, (y1+y2)//2])


def account_like(value):
    return bool(re.search(r'[@＠][\w.-]+|(?<!\w)\+?\d(?:[\s().-]*\d){6,}', value))


def editable(node):
    return node.get('editable') == 'true' or node.get('class', '').endswith(('EditText', 'AutoCompleteTextView'))


def private_field(node):
    resource = node.get('resource-id', '').rsplit('/', 1)[-1]
    return node.get('password') != 'false' or bool(re.search(
        r'user[_-]?name|account|handle|email|phone|pass(?:word|code)|sign[_-]?in|login|otp', resource, re.I))


def approved_ui(root, package, mode, selection):
    # Require the active hierarchy itself to belong to the verified window.
    if len(root) != 1 or root[0].get('package') != package:
        return {'ownedRoot': False}
    if mode == 'ui-owned-dump':
        # Preserve app attributes, including text, but do not traverse a foreign subtree.
        pending = [root[0]]
        while pending:
            node = pending.pop()
            for child in list(node):
                if child.get('package') == package:
                    pending.append(child)
                else:
                    node.remove(child)
        return {'ownedRoot': True, 'dump': ET.tostring(root, encoding='unicode')}

    parents = {child: node for node in root.iter() for child in node}

    def lineage(node):
        while node is not root:
            yield node
            node = parents[node]

    def owned(node):
        return all(parent.get('package') == package for parent in lineage(node))

    def visible(node):
        # AOSP's dumper omits invisible descendants rather than emitting a flag.
        return bounds(node) and all(parent.get('visible-to-user') != 'false' and parent.get('visible') != 'false'
                                    for parent in lineage(node))

    def enabled(node):
        return node.get('enabled') == 'true' and all(parent.get('enabled') != 'false' for parent in lineage(node))

    def contains(node, x, y):
        box = bounds(node)
        return box and box[0] <= x < box[2] and box[1] <= y < box[3]

    def safe_label(node, field):
        if editable(node) or private_field(node):
            return None
        value = node.get(field)
        return value if value and not account_like(value) else None

    def collection(node):
        return node.get('scrollable') == 'true' or node.get('class', '').endswith(
            ('RecyclerView', 'ListView', 'GridView', 'ScrollView', 'ViewPager', 'ViewPager2'))

    def row_with_other_labels(node):
        row = node
        for parent in list(lineage(node))[1:]:
            if collection(parent) and any(other is not node and (other.get('text') or other.get('content-desc'))
                                          for other in row.iter('node')):
                return True
            row = parent
        return False

    allowed = {'text': set(), 'content-desc': set()}
    for kind, value, row in selection['labels']:
        if kind == 'text':
            allowed['text'].add(value)
        elif kind == 'desc':
            allowed['content-desc'].add(value)
        if row is not None:
            allowed['text'].add(row)

    def masked_dump():
        def append(parent, node):
            if node.get('package') != package:
                return
            fields = {field: node.attrib[field] for field in ('package', 'bounds', 'enabled', 'clickable',
                      'focused', 'focusable', 'scrollable') if field in node.attrib}
            for field in ('class', 'resource-id'):
                item = node.get(field, '')
                if re.fullmatch(r'[\w.$:/-]+', item) and not account_like(item):
                    fields[field] = item
            for field in ('text', 'content-desc'):
                if field in node.attrib:
                    value = safe_label(node, field)
                    public_label = (value and len(value) <= 32 and value.isprintable() and not re.search(r'[\d@＠]', value)
                                    and node.get('clickable') == 'true' and not len(node) and not row_with_other_labels(node))
                    fields[field] = value if value and (value in allowed[field] or public_label) else (
                        '[REDACTED]' if node.attrib[field] else '')
            child = ET.SubElement(parent, 'node', fields)
            for subnode in node:
                append(child, subnode)

        result = ET.Element('hierarchy')
        for node in root:
            append(result, node)
        return ET.tostring(result, encoding='unicode')

    nodes = list(root.iter('node'))
    usable = [node for node in nodes if owned(node) and visible(node) and enabled(node)]
    if mode == 'ui-dump':
        return {'ownedRoot': True, 'dump': masked_dump()}
    def identity(node):
        indices = [list(parents[parent]).index(parent) for parent in lineage(node)]
        return {'node': [indices, node.get('class'), node.get('resource-id', '')], 'bounds': bounds(node)}

    def label_match(node, field):
        if field == 'resource-id':
            return node.get(field)
        if mode == 'ui-field' and editable(node) and not private_field(node):
            value = node.get(field)
            return value if value and not account_like(value) else None
        return safe_label(node, field)

    kind, value, anchor = selection['target']
    attr = {'text': 'text', 'desc': 'content-desc', 'id': 'resource-id'}[kind]
    candidates = [node for node in usable if (mode == 'ui-field' and value is None or label_match(node, attr) == value) and (
        mode == 'ui-field' and editable(node) and not private_field(node)
        or mode == 'ui-fixture-tap'
        or mode == 'ui-tap' and any(parent.get('clickable') == 'true' and enabled(parent) and visible(parent)
                                    for parent in lineage(node)))]
    if anchor is not None:
        matches = set()
        for label in usable:
            if safe_label(label, 'text') != anchor:
                continue
            for row in lineage(label):
                # Do not pair labels and buttons across a list or the app window.
                if row is root[0] or collection(row):
                    break
                siblings = {node for node in row.iter('node') if node is not label}
                nearby = siblings.intersection(candidates)
                if nearby:
                    matches.update(nearby)
                    break
        candidates = list(matches)
    if mode == 'ui-field':
        focused = [node for node in nodes if node.get('focused') == 'true']
        field = (identity(focused[0]) if len(focused) == 1 and focused[0] in candidates and not any(
            other.get('password') == 'true' and visible(other) for other in nodes) else None)
        return {'ownedRoot': True, 'target': field}
    reason = 'no-match' if not candidates else 'ambiguous' if len(candidates) > 1 else None
    if len(candidates) == 1:
        node, = candidates
        x1, y1, x2, y2 = bounds(node)
        x, y = (x1 + x2) // 2, (y1 + y2) // 2
        enclosing = set(lineage(node))
        # The target's own descendants are part of the approved control, not occluders.
        inside = set(node.iter('node'))
        # Within one window, nodes earlier in the hierarchy are drawn below the target
        # (for example a bottom sheet's touch-outside scrim); only later nodes can cover it.
        order = {item: index for index, item in enumerate(nodes)}
        if not (all(contains(parent, x, y) for parent in enclosing if bounds(parent)) and contains(root[0], x, y)):
            reason = 'outside-parent-bounds'
        else:
            covering = [other for other in nodes if other not in enclosing and other not in inside
                        and order[other] > order[node] and contains(other, x, y) and visible(other)
                        and (other.get('package') != package or other.get('clickable') == 'true')]
            if not covering:
                return {'ownedRoot': True, 'target': identity(node)}
            reason = 'covered-by-later-node'
    return {'ownedRoot': True, 'dump': masked_dump(), 'matches': len(candidates), 'reason': reason}


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] in ('--help', '-h'):
        print('Usage: device-debug-dialog.py PACKAGE MODE [SELECTION_JSON] < hierarchy.xml')
        sys.exit(0)
    try:
        package, mode = sys.argv[1:3]
        source = sys.argv[4] if len(sys.argv) > 4 else None
        root = activity_tree(package, sys.argv[5]) if source == 'activity-view' else read_dump()
        if mode in ('ui-dump', 'ui-owned-dump', 'ui-tap', 'ui-field', 'ui-fixture-tap', 'owned-tree'):
            view = owned_tree(root, package) if mode == 'owned-tree' else approved_ui(root, package, mode, json.loads(sys.argv[3]))
            if source and view['ownedRoot']:
                leaves = []
                def leaf_types(node):
                    children = [c for c in node if c.get('package') == package and c.get('visible-to-user') != 'false']
                    if not children:
                        leaves.append(node.get('class', ''))
                    for child in children:
                        leaf_types(child)
                leaf_types(root[0])
                opaque = len(leaves) == 1 and leaves[0].endswith('WebView')
                view['hierarchyInfo'] = dict(source=source, degraded=source == 'activity-view', opaque=opaque)
                if opaque:
                    view['hierarchyInfo'].update(reason='WEBVIEW_OPAQUE', next='Use the screenshot and coordinate tap; web content has no exposed nodes.')
                elif source == 'activity-view':
                    view['hierarchyInfo'].update(reason='NOT_IDLE', next='Native view structure only; use a screenshot for coordinates.')
            print(json.dumps(view))
        elif mode == 'post-install':
            print(post_install_marker(root, package))
        elif mode == 'test-prompt':
            print(json.dumps(test_modal(root, package, json.loads(sys.argv[3]))))
        elif mode == 'permission-controls':
            print(json.dumps(permission_controls(root, package, json.loads(sys.argv[3]))))
        elif mode == 'runtime-permission':
            if message := permission_message(root, package):
                print(json.dumps(message))
        else:
            print(json.dumps(inspect(root, package)))
    except (ET.ParseError, ValueError, RecursionError):
        print('invalid UIAutomator hierarchy', file=sys.stderr)
        sys.exit(42)
