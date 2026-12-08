"""Exact SpringBoard alert policy. Callers must independently prove ownership."""
import re


def permission(english, chinese):
    return (('en', '"{app}" Would Like to ' + english),
            ('zh', '\u201c{app}\u201d\u60f3\u8981' + chinese))


titles = {
    'microphone': permission('Access the Microphone', '\u8bbf\u95ee\u9ea6\u514b\u98ce'),
    'camera': permission('Access the Camera', '\u8bbf\u95ee\u76f8\u673a'),
    'photos': permission('Access Your Photos', '\u8bbf\u95ee\u4f60\u7684\u7167\u7247'),
    'local-network': permission('Find and Connect to Devices on Your Local Network', '\u67e5\u627e\u5e76\u8fde\u63a5\u5230\u672c\u5730\u7f51\u7edc\u4e0a\u7684\u8bbe\u5907'),
    'notifications': permission('Send You Notifications', '\u7ed9\u4f60\u53d1\u9001\u901a\u77e5'),
    'bluetooth': permission('Use Bluetooth', '\u4f7f\u7528\u84dd\u7259'),
    'motion': permission('Access Your Motion & Fitness Activity', '\u8bbf\u95ee\u4f60\u7684\u8fd0\u52a8\u4e0e\u5065\u8eab\u6d3b\u52a8'),
    'speech-recognition': permission('Access Speech Recognition', '\u8bbf\u95ee\u8bed\u97f3\u8bc6\u522b'),
    'contacts': permission('Access Your Contacts', '\u8bbf\u95ee\u4f60\u7684\u901a\u8baf\u5f55'),
    'calendar': permission('Access Your Calendar', '\u8bbf\u95ee\u4f60\u7684\u65e5\u5386'),
    'tracking': (('en', 'Allow "{app}" to track your activity across other companies\u2019 apps and websites?'),
                 ('en', 'Allow "{app}" to track your activity across other companies\' apps and websites?'),
                 ('zh', '\u5141\u8bb8\u201c{app}\u201d\u8ddf\u8e2a\u4f60\u5728\u5176\u4ed6\u516c\u53f8\u7684App\u548c\u7f51\u7ad9\u4e0a\u7684\u6d3b\u52a8\u5417\uff1f')),
    'open-in': (('en', 'Open in "{app}"?'), ('zh', '\u5728\u201c{app}\u201d\u4e2d\u6253\u5f00\uff1f')),
    'paste': (('en', '"{app}" Would Like to Paste'), ('zh', '\u201c{app}\u201d\u60f3\u8981\u7c98\u8d34')),
}

default_kinds = frozenset(('microphone', 'camera', 'photos', 'tracking', 'paste'))

never = (
    ('trust-computer', r'trust this computer|\u4fe1\u4efb\u6b64\u7535\u8111'),
    ('developer-trust', r'untrusted (?:enterprise )?developer|trust .*developer|developer mode|\u4e0d\u53d7\u4fe1\u4efb\u7684\u5f00\u53d1\u8005|\u5f00\u53d1\u8005\u6a21\u5f0f'),
    ('passcode', r'passcode|\u5bc6\u7801|\u53e3\u4ee4'),
    ('password', r'password'),
    ('apple-id', r'apple (?:id|account)|\u82f9\u679c\u8d26\u6237'),
    ('payment', r'payment|purchase|\u4ed8\u6b3e|\u8d2d\u4e70|\u652f\u4ed8'),
    ('software-update', r'software update|\u8f6f\u4ef6\u66f4\u65b0'),
    ('carrier', r'\bsim\b|\bcarrier\b|\u8fd0\u8425\u5546'),
    ('erase-reset', r'\berase\b|\breset\b|\u62b9\u6389|\u91cd\u7f6e'),
    ('profile-vpn', r'\bvpn\b|install.{0,40}profile|\u63cf\u8ff0\u6587\u4ef6'),
    ('location-always', r'\balways allow\b|location|\u59cb\u7ec8\u5141\u8bb8|\u4f4d\u7f6e'),
)

buttons = {
    'allow': {'en': ('Allow',), 'zh': ('\u5141\u8bb8',)},
    'deny': {'en': ("Don't Allow", 'Don\u2019t Allow'), 'zh': ('\u4e0d\u5141\u8bb8',)},
    'open': {'en': ('Open',), 'zh': ('\u6253\u5f00',)},
    'cancel': {'en': ('Cancel',), 'zh': ('\u53d6\u6d88',)},
    'paste': {'en': ('Allow Paste',), 'zh': ('\u5141\u8bb8\u7c98\u8d34',)},
    'deny-paste': {'en': ("Don't Allow Paste", 'Don\u2019t Allow Paste'), 'zh': ('\u4e0d\u5141\u8bb8\u7c98\u8d34',)},
    'no-track': {'en': ('Ask App Not to Track',), 'zh': ('\u8981\u6c42App\u4e0d\u8ddf\u8e2a', '\u8981\u6c42App\u4e0d\u8981\u8ddf\u8e2a')},
    'all-photos': {'en': ('Allow Full Access',), 'zh': ('\u5141\u8bb8\u5b8c\u5168\u8bbf\u95ee',)},
    'select-photos': {
        'en': ('Select Photos', 'Select Photos...', 'Select Photos\u2026', 'Limit Access'),
        'zh': ('\u9009\u62e9\u7167\u7247', '\u9009\u62e9\u7167\u7247...', '\u9009\u62e9\u7167\u7247\u2026', '\u9650\u5236\u8bbf\u95ee'),
    },
}


def blocked_kind(text):
    return next((kind for kind, pattern in never if re.search(pattern, text, re.IGNORECASE)), None)


def classify_alert(title, labels, app, grant, dismiss, body=()):
    # iOS varies typographic quotes; normalize only these delimiters, not names.
    blocked = blocked_kind('\n'.join((title, *body)))
    if blocked:
        return blocked, None
    match = [(kind, locale) for kind, variants in titles.items() for locale, text in variants
             if title in (text.format(app=app), text.replace('"{app}"', '\u201c{app}\u201d').format(app=app),
                          text.replace('\u201c{app}\u201d', '"{app}"').format(app=app))]
    if len(match) != 1:
        return 'unrecognized', None
    kind, locale = match[0]
    # Routing dialogs may identify a second app in the message, not the title.
    if kind in ('open-in', 'paste') and any(line.strip() for line in body):
        return 'unrecognized', None
    for line in body:
        for pattern in (r'"([^"\n]+)"', r'\u201c([^\u201d\n]+)\u201d', r'\u300c([^\u300d\n]+)\u300d'):
            if any(name != app for name in re.findall(pattern, line)):
                return 'unrecognized', None
    if kind not in (default_kinds if grant is True else grant or ()):
        return kind, None
    if kind == 'tracking':
        policy = 'no-track'
    elif kind == 'open-in':
        policy = 'cancel' if dismiss else 'open'
    elif kind == 'paste':
        policy = 'deny-paste' if dismiss else 'paste'
    elif dismiss:
        policy = 'deny'
    elif kind == 'photos':
        full = isinstance(grant, list) and 'photos-full-access' in grant
        policy = 'select-photos'
        if full and any(b in buttons['all-photos'][locale] for b in labels):
            policy = 'all-photos'
        elif full and len(labels) == 2 and any(b in buttons['deny'][locale] for b in labels) \
                and any(b in buttons['allow'][locale] for b in labels):
            policy = 'allow'
    else:
        policy = 'allow'
    matches = [label for label in labels if label in buttons[policy][locale]]
    return kind, matches[0] if len(matches) == 1 else None
