"""Dora UI observations; reuse the shared permission and debug-dialog policies."""
import json
import copy
import pathlib
import re
import runpy
import sys
import unicodedata


def main():
    here = pathlib.Path(__file__).parent
    policy = runpy.run_path(str(here / 'device-wda-alerts.py'))
    # Older kits carried location/developer-trust bans. Dora uses the current
    # test-device policy while sharing the remaining explicit never-list.
    obsolete = {'location-always', 'developer-trust', 'carrier', 'profile-vpn'}
    def blocked(text):
        for kind, pattern in policy['never']:
            if kind not in obsolete and re.search(pattern, text, re.I):
                return kind
        if re.search(r'configuration profile|install.{0,40}profile|描述文件', text, re.I):
            return 'profile-install'
        return None
    # Compatibility until the common most-permissive policy is present.
    choices = policy.get('allow', ('Precise: Off', 'Turn On All', 'Change to Always Allow',
        'Always Allow', 'Allow Always', 'Allow Full Access', 'Allow Access to All Photos',
        'Allow Access to All Contacts', 'Allow Full Calendar Access', 'Allow While Using App',
        'Allow While Using the App', 'Allow Paste', 'Allow', 'Open', 'OK', 'Got It',
        '始终允许', '允许完全访问', '使用App时允许', '允许粘贴', '允许', '打开', '好', '确定'))
    mode, bundle, name = sys.argv[1:4]
    if mode == 'ios-alert':
        def normalized(value):
            return unicodedata.normalize('NFKC', policy['normalize_title'](value)).casefold().rstrip('?.。')

        def exact_kind(title, app, eligible=None):
            # Dora iOS 26 uses full-width punctuation and shorter Chinese titles.
            kinds = policy['titles']
            for kind, variants in kinds.items():
                if eligible is not None and kind not in eligible:
                    continue
                if any(normalized(title) == normalized(template.format(app=app)) for _, template in variants):
                    return kind
            for kind, resource in (('photos', '照片'), ('notifications', '通知')):
                if eligible is not None and kind not in eligible:
                    continue
                for verb in ('想访问', '想要访问', '想向你发送', '想要向您发送'):
                    for owner in ('', '你的', '您的'):
                        if normalized(title) == normalized(f'“{app}”{verb}{owner}{resource}'):
                            return kind
            return None

        observation = json.load(sys.stdin)
        text, buttons = observation['text'], observation['buttons']
        if not text:
            return {'none': True}
        title, *body = text.splitlines()
        verification = {
            'Apple账户验证': ('以后', '设置'),
            'Apple Account Verification': ('Later', 'Settings'),
        }.get(title)
        if verification:
            dismiss, settings = verification
            if sorted(buttons) != sorted([dismiss, settings]) or observation.get('button') not in (None, dismiss):
                return {'blocked': 'apple-verification-unverified'}
            return {'button': dismiss, 'dismissOnly': 'apple-account-verification'}
        if observation.get('editable'):
            return {'blocked': 'editable-prompt'}
        if observation.get('testPrompt'):
            denied = policy['test_prompt_block'](title, body, buttons)
            if denied:
                return {'blocked': denied}
            if policy['foreign_permission_title'](title, name):
                return {'blocked': 'unverified-app-prompt'}
        normalized_title = policy['normalize_title'](title)
        wireless_title = normalized_title.rstrip('?.？。').casefold()
        if re.search(r'无线数据|\bwireless data\b|\bwlan\s*&\s*cellular\b', wireless_title):
            owned_titles = {f'允许"{name}"使用无线数据'.casefold()}
            for service in ('Wireless Data', 'WLAN & Cellular'):
                owned_titles.update(request.casefold() for request in (
                    f'Allow "{name}" to Use {service}', f'Allow {name} to Use {service}',
                    f'"{name}" Would Like to Use {service}', f'{name} Would Like to Use {service}'))
            if wireless_title not in owned_titles:
                return {'blocked': 'unverified-app-prompt'}
            if kind := blocked('\n'.join((text, *buttons))):
                return {'blocked': kind}
            broad = [label for label in buttons if label.casefold() in ('无线局域网与蜂窝网络', 'wlan & cellular')]
            if len(broad) != 1 or observation.get('button') not in (None, broad[0]):
                return {'blocked': 'unverified-button'}
            return {'button': broad[0], 'permission': 'wireless-data'}
        if observation.get('testPrompt') and policy['promo_prompt'](title, body):
            selected = policy['test_prompt_button'](title, body, buttons, observation.get('button'))
            return {'button': selected} if selected else {'blocked': 'unverified-button'}
        if (not observation.get('testPrompt') or exact_kind(title, name)) and (kind := blocked(text)):
            return {'blocked': kind}
        fallback = lambda: policy['test_prompt_button'](title, body, buttons, observation.get('button')) if observation.get('testPrompt') else None
        if not re.search(r'(?<!\w)' + re.escape(name) + r'(?!\w)', title):
            return {'button': selected} if (selected := fallback()) else {'blocked': 'unverified-app-prompt'}
        kind, _ = policy['classify_alert'](title, buttons, name, body=body)
        kind = exact_kind(title, name) or kind
        permission_kinds = {'notifications', 'location', 'local-network', 'tracking', 'camera', 'microphone', 'photos'}
        name_pattern = r'(?<!\w)' + re.escape(name) + r'(?!\w)'
        action = r'(?:would like|wants? to|is requesting)'
        normal_prompt = re.match(r'^"?' + name_pattern + r'"?\s+' + action + r'\b', normalized_title, re.I)
        ask_prompt = re.match(r'^Allow\s+"?' + name_pattern + r'"?\s+to\b', normalized_title, re.I)
        exact_title = exact_kind(title, name, permission_kinds) == kind
        if kind not in permission_kinds or not (exact_title or normal_prompt or ask_prompt):
            return {'button': selected} if (selected := fallback()) else {'blocked': 'unrecognized-prompt'}
        if kind in ('camera', 'microphone', 'local-network'):
            if not exact_title:
                return {'blocked': 'unrecognized-prompt'}
            # Keep the legacy single acknowledgement, but never infer consent
            # from a keyword, an arbitrary control, or an extra button.
            if len(buttons) == 1 and buttons[0] in ('OK', '好', '确定'):
                selected = buttons[0]
            else:
                # Keep the shared exact-pair controls, using its canonical title
                # after Dora-only punctuation/case normalization.
                canonical = policy['titles'][kind][0][1].format(app=name)
                _, selected = policy['classify_scoped_permission'](canonical, buttons, name, body, None, pair_only=True)
            if not selected or observation.get('button') not in (None, selected):
                return {'blocked': 'unverified-button'}
            return {'button': selected, 'permission': kind} if kind == 'local-network' else {'button': selected}
        grant_choices = ('Allow Tracking', '允许跟踪', '允许所有照片') + tuple(choice for choice in choices if choice not in
                              ('Allow Paste', 'Allow Paste…', '允许粘贴', 'Open', '打开', 'Got It', '知道了',
                               'Allow Access to All Contacts', 'Allow Full Calendar Access', 'Allow Add Events Only'))
        selected = observation.get('button')
        if selected and (buttons.count(selected) != 1 or selected not in grant_choices):
            return {'blocked': 'unverified-button'}
        selected = selected or next((choice for choice in grant_choices if buttons.count(choice) == 1), None)
        return {'button': selected} if selected else {'blocked': 'unrecognized-prompt'}
    parser = runpy.run_path(str(here / 'device-debug-dialog.py'))
    if mode == 'android-prompt-ocr':
        data = json.load(sys.stdin)
        lines, labels = data['lines'], data['labels']
        if denied := parser['android_prompt_block'](policy, lines, labels):
            return {'blocked': denied}
        title, *body = lines or ['']
        return {'button': parser['android_prompt_button'](policy, title, body, labels),
                'promo': policy['promo_prompt'](title, body)}
    root = parser['read_dump']()
    nodes = list(root.iter('node'))
    if mode == 'focused':
        fields = [n for n in nodes if n.get('package') == bundle and n.get('focused') == 'true'
                  and n.get('enabled') == 'true' and n.get('class', '').endswith('EditText')
                  and n.get('password') != 'true']
        if len(fields) != 1:
            return {'blocked': 'editable-field-unverified'}
        field = fields[0]
        if blocked(' '.join(field.get(n, '') for n in ('text', 'hint', 'content-desc', 'resource-id'))):
            return {'blocked': 'account-field'}
        return {'field': 'id:' + field.get('resource-id')} if field.get('resource-id') else {'blocked': 'field-id-unavailable'}
    # The debug parser proves the exact IGNORE FOREVER and subsequent Confirm targets.
    debug = parser['inspect'](copy.deepcopy(root), bundle)
    if debug and debug.get('center'):
        return {'button': 'IGNORE FOREVER', 'point': debug['center']}
    if debug and debug.get('confirmationCenter') and mode in ('confirm-debug', 'test-confirm-debug'):
        return {'button': 'Confirm', 'point': debug['confirmationCenter']}
    owners = {n.get('package') for n in nodes if n.get('package')}
    controllers = {'com.android.permissioncontroller', 'com.google.android.permissioncontroller',
                   'com.android.packageinstaller', 'com.google.android.packageinstaller'}
    if owners == {bundle}:
        view = parser['test_modal'](root, bundle, {'name': name, 'fallback': mode in ('test-alert', 'test-confirm-debug')})
        return dict(view, appModal=True) if view.get('point') or view.get('modal') else view
    if not owners or not owners <= controllers:
        return {'none': True}
    controller = root[0].get('package')
    choose = parser.get('permission_controls')
    if choose:
        result = choose(root, controller, {'name': name, 'testPrompt': True})
        return dict(result, kind=result.get('kind', 'runtime-permission')) if result.get('point') else {'blocked': result.get('blocked', 'unrecognized-permission-prompt')}
    message = parser['permission_message'](root, controller)
    if not message or blocked(message) or not re.search(r'^(?:Allow|Choose whether to allow)\s+[“"]?' + re.escape(name) + r'[”"]?\s+to\b|^(?:是否)?允许[“"]?' + re.escape(name), message, re.I):
        return {'blocked': 'unverified-permission-prompt'}
    precise = [n for n in nodes if n.get('resource-id', '').endswith(':id/permission_location_accuracy_radio_fine')
               and n.get('checked') == 'false' and n.get('enabled') == 'true']
    ranked = ('Change to allow all the time', 'Allow all the time', 'Always allow', 'Allow full access',
              'Allow all', 'While using the app', 'While using this app', *choices, 'Only this time')
    for choice in ('Precise', *ranked):
        selected = precise if choice == 'Precise' else [n for n in nodes if n.get('text', '').casefold() == choice.casefold()
                   and n.get('enabled') == n.get('clickable') == 'true']
        if len(selected) == 1 and (box := parser['bounds'](selected[0])):
            x1, y1, x2, y2 = box
            return {'button': choice, 'point': [(x1 + x2) // 2, (y1 + y2) // 2]}
    return {'blocked': 'unrecognized-permission-prompt'}


if __name__ == '__main__':
    if sys.argv[1:2] in (['--help'], ['-h']):
        print('Usage: dora-ui.py MODE BUNDLE NAME ...  (internal helper for res device dora-ios)')
        sys.exit(0)
    try:
        print(json.dumps(main()))
    except Exception:
        sys.exit(1)
