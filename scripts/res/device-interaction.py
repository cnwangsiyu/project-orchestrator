"""Normalize the active app's accessibility tree; never export private field values."""
import re


def owned_tree(root, package, ios=False):
    if ios:
        apps = [n for n in root.iter() if n.tag == 'XCUIElementTypeApplication']
        if len(apps) != 1:
            return {'ownedRoot': False}
        top = apps[0]
    else:
        if len(root) != 1 or root[0].get('package') != package:
            return {'ownedRoot': False}
        top = root[0]
    nodes = []

    def visit(n, parent, path, visible, enabled):
        if not ios and n.get('package') != package:
            return
        a = n.attrib
        kind = a.get('type', n.tag) if ios else a.get('class', '')
        identifier = a.get('name', '') if ios else a.get('resource-id', '')
        desc = a.get('label' if ios else 'content-desc', '')
        editable = kind in ('XCUIElementTypeTextField', 'XCUIElementTypeTextView') if ios else (
            a.get('editable') == 'true' or kind.endswith(('EditText', 'AutoCompleteTextView')))
        private = ('SecureText' in kind or a.get('password') == 'true' or editable and re.search(
            r'pass(?:word|code)|verification.?code|one.?time|sign.?in|login|\botp\b', identifier + ' ' + desc, re.I))
        if ios:
            rect = [float(a.get(k, 0)) for k in ('x', 'y', 'width', 'height')]
            x, y, w, h = rect
            box = [x, y, x+w, y+h] if w > 0 and h > 0 else None
            text = desc
        else:
            m = re.fullmatch(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', a.get('bounds', ''))
            box = list(map(int, m.groups())) if m else None
            text = a.get('text', '')
        visible = visible and a.get('visible', 'true') != 'false' and a.get('visible-to-user') != 'false'
        enabled = enabled and a.get('enabled') != 'false'
        ref = len(nodes)
        nodes.append(dict(parent=parent, path=path, type=kind, id='' if private else identifier,
                          text='' if private else text, desc='' if private else desc, bounds=box,
                          visible=bool(visible and box and box[0] < box[2] and box[1] < box[3]), enabled=enabled,
                          editable=bool(editable and not private), focused=a.get('focused') == 'true'))
        if not private:
            for i, child in enumerate(n):
                visit(child, ref, f'{path}.{i}', visible, enabled)

    visit(top, None, '0', True, True)
    return dict(ownedRoot=True, hierarchy=nodes)


def wda_interaction(target, session, request, width, height):
    bundle, pid, name = (request[k] for k in ('bundle', 'pid', 'name'))
    try:
        with usb_wda(TestTap, target, session, width, height, runner=request['runnerBundle'], tool_lookup=request.get('toolLookup')) as client:
            guard = lambda: client.guard(bundle, pid, name)
            guard()
            op = request['op']
            if op == 'tree':
                tree = owned_tree(ET.fromstring(client.call('/source')), bundle, ios=True)
                guard()
                if not tree['ownedRoot']:
                    raise TapRefused('FOREGROUND_MISMATCH')
                windows = [n for n in tree['hierarchy'] if n['type'] == 'XCUIElementTypeWindow' and n['visible']]
                window = (windows[0]['id'] or 'window@' + windows[0]['path']) if len(windows) == 1 else None
                return dict(status='PASS', window=window, **tree)
            if op == 'focus':
                return dict(status='PASS')
            if op in ('clear', 'text'):
                kind, value = request['selector']
                _, handle, _ = client.sample(kind, value, name_fallback=True)
                base = '/element/' + handle
                if client.call(base + '/attribute/type') not in ('XCUIElementTypeTextField', 'XCUIElementTypeTextView'):
                    raise TapRefused('UI_FIELD_UNVERIFIED')
                guard()
                client.call(base + '/click', {})
                guard()
                if element_id(client.call('/element/active')) != handle:
                    raise TapRefused('UI_FIELD_UNVERIFIED')
                client.call(base + ('/clear' if op == 'clear' else '/value'), {} if op == 'clear' else {'value': list(request['value'])})
            elif op == 'press':
                if request['key'] == 'home':
                    client.call('/wda/pressButton', {'name': 'home'})
                    for _ in range(10):
                        if [a.get('bundleId') for a in client.call('/wda/apps/list')] == ['com.apple.springboard']:
                            return dict(status='PASS', foreground=False)
                        time.sleep(0.2)
                    raise TapRefused('KEYEVENT_UNVERIFIED')
                client.call('/wda/keys', {'value': ['\n']})
            else:
                (x, y), (u, v) = request['points']
                if not all(0 <= a < width and 0 <= b < height for a, b in [(x, y), (u, v)]):
                    raise TapRefused('UI_TARGET_UNRESOLVED')
                # W3C actions distinguish a moving swipe from a hold-then-drag.
                actions = [dict(type='pointerMove', duration=0, x=x, y=y), dict(type='pointerDown', button=0)]
                if op in ('long-press', 'drag'):
                    actions.append(dict(type='pause', duration=request['duration'] if op == 'long-press' else 500))
                if op != 'long-press':
                    actions.append(dict(type='pointerMove', duration=request['duration'], x=u, y=v))
                actions.append(dict(type='pointerUp', button=0))
                client.call('/actions', {'actions': [dict(type='pointer', id='finger', parameters={'pointerType': 'touch'}, actions=actions)]})
            guard()
            return dict(status='PASS', foreground=True)
    except TapRefused as exc:
        return exc.result
    except WdaUnavailable as exc:
        return dict(status='WDA_UNAVAILABLE', reason=str(exc))
    except wda_errors + (ET.ParseError,):
        return dict(status='INTERACTION_UNVERIFIED')
