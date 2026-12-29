"""Exact SpringBoard alert policy. Callers must independently prove ownership."""
import re


def permission(english, chinese):
    return (('en', '"{app}" Would Like to ' + english),
            ('zh', '\u201c{app}\u201d\u60f3\u8981' + chinese))


titles = {
    'microphone': permission('Access the Microphone', '\u8bbf\u95ee\u9ea6\u514b\u98ce'),
    'camera': permission('Access the Camera', '\u8bbf\u95ee\u76f8\u673a'),
    'photos': permission('Access Your Photos', '\u8bbf\u95ee\u4f60\u7684\u7167\u7247'),
    'local-network': permission('Find and Connect to Devices on Your Local Network', '\u67e5\u627e\u5e76\u8fde\u63a5\u5230\u672c\u5730\u7f51\u7edc\u4e0a\u7684\u8bbe\u5907')
        + (('en', '"{app}" would like to find and connect to devices on your local network'),),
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

# Newer Chinese iOS titles also use 想访问… and may end in a fullwidth period (T426, iOS 26.2).
# Keep an exact display-name slot; neither body text nor button count proves ownership.
for kind, resource in (('camera', '相机'), ('microphone', '麦克风'), ('local-network', '本地网络')):
    titles[kind] += tuple(('zh', '“{app}”' + verb + owner + resource + end)
                          for verb in ('想访问', '想要访问') for owner in ('', '你的', '您的') for end in ('', '。'))
for kind, resource in (('camera', 'camera'), ('microphone', 'microphone')):
    titles[kind] += (('en', '"{app}" would like to access the ' + resource),)
# Seen on the iPhone 11 (T492).
titles['photos'] += (('en', '"{app}" Would Like to Access Your Photo Library'),)
titles['local-network'] += (
    ('zh', '允许“{app}”查找本地网络中的设备？'),
    ('en', 'Allow "{app}" to find devices on local networks?'),
    ('en', 'Allow "{app}" to find devices on your local network?'),
    ('en', '"{app}" Would Like to Find Devices on Your Local Network'),
) + tuple(('zh', '“{app}”' + verb + '查找并连接到本地网络上的设备' + end)
          for verb in ('想', '想要') for end in ('', '。', '？'))


def normalize_title(title):
    return title.translate(str.maketrans('“”「」', '""""'))


def exact_permission_kind(title, app, eligible=None):
    normalized = normalize_title(title)
    return next((kind for kind, variants in titles.items() if eligible is None or kind in eligible
                 for _, template in variants if normalized == normalize_title(template.format(app=app))), None)


never = (
    ('trust-computer', r'trust this computer|信任此电脑'),
    ('passcode', r'passcode|password|密码|口令'),
    ('apple-id', r'apple\s*(?:id|account|账户)|苹果账户'),
    ('payment', r'payment|purchase|apple pay|付款|购买|支付'),
    ('software-update', r'software update|软件更新'),
    ('erase-reset', r'\berase\b|\breset\b|抹掉|还原|恢复出厂'),
    ('profile-install', r'configuration profile|install.{0,40}profile|描述文件'),
)

# Most permissive first, independent of button order or locale.
precise_off = ('Precise: Off', '精确位置：关闭', '精确位置：关')
allow = precise_off + ('Turn On All', '全部打开', 'Change to Always Allow', '更改为始终允许',
         'Always Allow', 'Allow Always', '始终允许', 'Allow Full Access', 'Allow Access to All Photos', 'Allow Access to All Contacts', 'Allow Full Calendar Access', '允许完全访问', '允许访问所有照片',
         'Allow While Using App', 'Allow While Using the App', '使用App时允许', '使用 App 时允许',
         'Allow Paste', '允许粘贴', 'Allow', '允许', 'Open', '打开', 'OK', '好', '确定', 'Got It', '知道了', 'Allow Once', '允许一次', 'Allow Add Events Only', 'Select Photos', 'Select Photos…', '选择照片')
deny = ("Don't Allow", 'Don’t Allow', "Don't Allow Paste", 'Don’t Allow Paste', 'Ask App Not to Track', 'Cancel', '不允许', '拒绝', '取消')
permission_denials = ("Don't Allow", 'Don’t Allow', '不允许')
tracking_denials = ('Ask App Not to Track', '要求App不跟踪')
extra = {
    'location': r'location|位置', 'notifications': r'(?:critical|time.sensitive) alerts?|notifications|通知|警报',
    'homekit': r'home data|homekit|家庭数据', 'health': r'health|健康', 'face-id': r'face id|面容',
    'contacts': r'contacts|通讯录', 'calendar': r'calendar|日历', 'paste': r'paste|粘贴',
    'camera': r'camera|相机', 'microphone': r'microphone|麦克风', 'motion': r'motion|fitness|运动',
    'speech-recognition': r'speech recognition|语音识别', 'tracking': r'\btrack(?:ing)?\b|跟踪', 'photos': r'photos|照片', 'bluetooth': r'bluetooth|蓝牙', 'local-network': r'local network|本地网络',
}


# locationd's own titles (macOS locationd.loctable, en and zh_CN). They stay out
# of `titles`, which Dora and the scoped paths also match against.
location_titles = (
    'Allow "{app}" to use your location?', '允许“{app}”使用你的位置？',
    'Allow "{app}" to use your location even when you are not using the app?',
    'Allow "{app}" to also use your location even when you are not using the app?',
    '允许“{app}”在你并未使用该App时使用你的位置吗？',
    'Change location access for "{app}"?',
)
location_grants = ('Change to Always Allow', '更改为始终允许', 'Always Allow', 'Allow Always', '始终允许',
                   'Allow While Using App', 'Allow While Using the App', '使用App时允许', '使用 App 时允许', 'Allow Once', '允许一次')
# Broadest first. A kind without one of these labels uses the generic affirmatives.
broad_grants = {
    'photos': ('Allow Full Access', 'Allow Access to All Photos', '允许完全访问', '允许访问所有照片'),
    'contacts': ('Allow Full Access', 'Allow Access to All Contacts', '允许完全访问'),
    'calendar': ('Allow Full Access', 'Allow Full Calendar Access', '允许完全访问'),
    'location': location_grants,
}


def exact_location_title(title, app):
    normalized = normalize_title(title)
    return any(normalized == normalize_title(template.format(app=app)) for template in location_titles)


transfer_kinds = ('camera', 'microphone', 'photos', 'local-network', 'notifications', 'tracking')
borrowed_kinds = transfer_kinds + ('bluetooth', 'motion', 'speech-recognition', 'contacts', 'calendar')


def classify_scoped_permission(title, labels, app, body, button, *, borrowed=False, pair_only=False):
    normalized = normalize_title(title)
    # Both scopes require the OS title naming the installed app. They never
    # use the ordinary path's keyword fallback or arbitrary named buttons.
    eligible = borrowed_kinds if borrowed else transfer_kinds
    kind = exact_permission_kind(title, app, eligible)
    if borrowed and normalized in (f'Allow "{app}" to use your location?', f'Change location access for "{app}"?'):
        kind = 'location'
    result = kind or 'unrecognized', None
    if not kind or blocked_kind('\n'.join((title, *body, *labels))):
        return result
    grants = ('Allow', '允许')
    denials = ("Don't Allow", 'Don’t Allow', '不允许', '拒绝')
    if kind in ('camera', 'microphone', 'local-network'):
        grants += ('OK', '好', '确定')
    if kind == 'photos':
        grants = ('Allow Full Access', 'Allow Access to All Photos', '允许完全访问', '允许访问所有照片') + grants
    if kind == 'tracking':
        denials += ('Ask App Not to Track', '要求App不跟踪')
    if borrowed and kind == 'location':
        grants = location_grants
    if pair_only:
        # A mixed app tree may not supply extra buttons. Require the exact
        # affirmative/negative pair for this permission, not just two labels.
        if len(labels) != 2 or sum(label in grants for label in labels) != 1 or sum(label in denials for label in labels) != 1:
            return result
    elif not borrowed and not any(label in denials for label in labels):
        return result
    if button:
        return kind, button if not borrowed and button in grants + denials and labels.count(button) == 1 else None
    for choice in grants:
        if choice in labels:
            return kind, choice if labels.count(choice) == 1 else None
    return result


def blocked_kind(text):
    return next((kind for kind, pattern in never if re.search(pattern, text, re.IGNORECASE)), None)


# Check the entire modal before choosing a control, even for an explicit label.
forbidden_prompt = (
    ('payment', r'\b(?:pay(?:ment)?|purchas(?:e|ing)|buy|checkout|subscri(?:be|ption)|billing)\b|付款|支付|购买|订阅|扣款'),
    ('destructive', r'\b(?:delet(?:e|ion)|erase|reset|uninstall|sign[ -]?out|log[ -]?out|remove (?:your |this )?account)\b|删除|抹掉|擦除|重置|卸载|退出登录|退出帳號|移除帐[号户]|注销'),
    ('credential-entry', r'\b(?:enter|type|input|provide|verify|confirm)\b[^\n.!?]{0,80}\b(?:password|passcode|pin|verification code|security code|one[- ]time code|credentials?)\b|\b(?:password|passcode|verification code|security code)\b\s*[:：]|(?:输入|輸入|填写|验证|確認).{0,24}(?:密码|密碼|口令|验证码|驗證碼|凭据)|\bsign[ -]?in\b[^\n.!?]{0,50}\b(?:apple (?:id|account)|your account)\b|登录.{0,20}(?:Apple\s*(?:ID|帐[号户]|账户)|帐[号户]|账户)'),
    ('host-debug', r'\bErrCode\b|Sandbox-AG Control|Are you sure you want to ignore it\?'),
    ('protected-system', r'trust this computer|configuration profile|信任此电脑|描述文件'),
)


def test_prompt_block(title, body, labels):
    text = '\n'.join((title, *body, *labels))
    return next((kind for kind, pattern in forbidden_prompt if re.search(pattern, text, re.I)), None)


def promo_prompt(title, body):
    return bool(re.search(r'\b(?:updat(?:e[ds]?|ing)|upgrade|rating|rate (?:this|us)|promotion|new version|special offer)\b|更新|升级|评分|好评|促销',
                          '\n'.join((title, *body)), re.I))


def test_prompt_button(title, body, labels, requested=None):
    if test_prompt_block(title, body, labels):
        return None
    defer = ('稍后', 'Not Now', '关闭', 'Close')
    proceed = ('允许', 'Allow', '好', 'OK', '继续', 'Continue', '同意', 'Agree', '知道了', '稍后', 'Not Now', 'Close')
    for choice in defer if promo_prompt(title, body) else proceed:
        matches = [label for label in labels if label.strip().casefold() == choice.casefold()]
        if matches:
            return matches[0] if len(matches) == 1 and requested in (None, matches[0]) else None
    return None


def foreign_permission_title(title, app):
    # An explicit requester in a system permission title still must be ours.
    match = re.match(r'^(?:Allow )?"([^"\n]+)"\s*(?:would like|wants? to|to\b|想|要)|^允许"([^"\n]+)"',
                     normalize_title(title), re.I)
    return bool(match and (match[1] or match[2]) != app)


def classify_alert(title, labels, app, dismiss=False, body=(), button=None):
    blocked = blocked_kind('\n'.join((title, *body, *labels)))
    if blocked:
        return blocked, None
    normalized = normalize_title(title)
    kind = exact_permission_kind(title, app)
    names = re.findall(r'"([^"\n]+)"', normalized)
    if names and names[0] != app:
        return 'unverified-owner', None
    if not kind and re.search(r'(?<!\w)' + re.escape(app) + r'(?!\w)', ' '.join((title, *body))):
        kind = next((k for k, pattern in extra.items() if re.search(pattern, title, re.I)), None)
    if kind is None and len(labels) == 1 and labels[0] in ('OK', '好', '确定', 'Got It', '知道了'):
        kind = 'acknowledgement'
    priorities = (button,) if button else deny if dismiss and kind else allow if kind else ()
    for choice in priorities:
        if choice in labels:
            return kind or 'named-button', choice if labels.count(choice) == 1 else None
    return kind or 'unrecognized', None
