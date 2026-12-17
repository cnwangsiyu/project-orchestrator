"""Inspect test flags and instrumentation in package code, without extracting signing material."""
import argparse
import hashlib
import json
import os
import plistlib
import re
import stat
import struct
import zipfile
import zlib
from pathlib import Path

MACH = {bytes.fromhex(x) for x in ['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca']}
COVERAGE = [b'__llvm_prf', b'__llvm_cov', b'__llvm_profile', b'__gcov_', b'__gcov0', b'.llvm_prf', b'.llvm_cov', b'$jacoco', b'Lorg/jacoco/']
ELF_COVERAGE_SYMBOL = re.compile(rb'__gcov_|__llvm_profile')
DEFAULT_CONFIG = 'Lcom/ss/android/ugc/aweme/offline/feedbacker/BuildConfig;'


def manifest_metadata(buf):
    if buf.lstrip().startswith(b'<'):
        from xml.etree import ElementTree
        root = ElementTree.fromstring(buf)
        return {'bundle': root.get('package'), 'version': root.get('{http://schemas.android.com/apk/res/android}versionName')}
    offset, strings = 8, []
    def short(at): return struct.unpack_from('<H', buf, at)[0]
    def uint(at): return struct.unpack_from('<I', buf, at)[0]
    if len(buf) < 8 or short(0) != 3 or uint(4) != len(buf):
        raise ValueError('invalid APK manifest')
    while offset < len(buf):
        kind, header, size = struct.unpack_from('<HHI', buf, offset)
        if size < header or header < 8 or offset + size > len(buf):
            raise ValueError('invalid manifest chunk')
        if kind == 1:
            count, flags, start = uint(offset + 8), uint(offset + 16), uint(offset + 20)
            for index in range(count):
                at = offset + start + uint(offset + header + index * 4)
                if flags & 256:
                    def length(pos):
                        value = buf[pos]; pos += 1
                        if value & 128: value = (value & 127) * 256 + buf[pos]; pos += 1
                        return value, pos
                    _, at = length(at); length_bytes, at = length(at)
                    strings.append(buf[at:at + length_bytes].decode('utf-8'))
                else:
                    length_units = short(at); at += 2
                    if length_units & 32768: length_units = ((length_units & 32767) << 16) | short(at); at += 2
                    strings.append(buf[at:at + length_units * 2].decode('utf-16le'))
        if kind == 0x102 and strings[uint(offset + 20)] == 'manifest':
            start, width, count = short(offset + 24), short(offset + 26), short(offset + 28)
            if width < 20 or offset + 16 + start + width * count > offset + size:
                raise ValueError('manifest attributes out of range')
            attributes = {}
            for index in range(count):
                at = offset + 16 + start + width * index
                name, raw, value_type, value = strings[uint(at + 4)], uint(at + 8), buf[at + 15], uint(at + 16)
                attributes[name] = strings[raw] if raw != 0xffffffff else strings[value] if value_type == 3 else value
            return {'bundle': attributes.get('package'), 'version': attributes.get('versionName')}
        offset += size
    raise ValueError('manifest root missing')


def dex_flags(buf, requested):
    """Resolve static final boolean encoded values; a string occurrence cannot qualify."""
    def uint(offset):
        if offset < 0 or offset + 4 > len(buf):
            raise ValueError('DEX offset out of range')
        return struct.unpack_from('<I', buf, offset)[0]

    def uleb(offset):
        value = 0
        for shift in range(0, 35, 7):
            if offset >= len(buf):
                raise ValueError('truncated DEX value')
            byte = buf[offset]; offset += 1
            value |= (byte & 127) << shift
            if byte < 128:
                return value, offset
        raise ValueError('invalid DEX ULEB128')

    if len(buf) < 112 or not re.fullmatch(rb'dex\n0(?:35|37|38|39|40)\x00', buf[:8]) or uint(32) != len(buf) or uint(36) != 112 or uint(40) != 0x12345678:
        raise ValueError('unsupported or malformed DEX header')
    if hashlib.sha1(buf[32:]).digest() != buf[12:32] or zlib.adler32(buf[12:]) & 0xffffffff != uint(8):
        raise ValueError('DEX checksum mismatch')
    strings_count, strings_off = uint(56), uint(60)
    types_count, types_off = uint(64), uint(68)
    fields_count, fields_off = uint(80), uint(84)
    classes_count, classes_off = uint(96), uint(100)
    for count, offset, width in [(strings_count, strings_off, 4), (types_count, types_off, 4), (fields_count, fields_off, 8), (classes_count, classes_off, 32)]:
        if offset + count * width > len(buf):
            raise ValueError('DEX table out of range')

    def string(index):
        if index >= strings_count:
            raise ValueError('invalid DEX string index')
        _, offset = uleb(uint(strings_off + 4 * index))
        end = buf.find(b'\0', offset)
        if end < 0:
            raise ValueError('unterminated DEX string')
        return buf[offset:end].decode('utf-8', errors='replace')

    def typename(index):
        if index >= types_count:
            raise ValueError('invalid DEX type index')
        return string(uint(types_off + index * 4))

    found = []
    for index in range(classes_count):
        base = classes_off + index * 32
        descriptor = typename(uint(base))
        if descriptor not in requested:
            continue
        offset, values_off = uint(base + 24), uint(base + 28)
        if not offset:
            continue
        counts = []
        for _ in range(4):
            count, offset = uleb(offset); counts.append(count)
        static_fields, field_index = [], 0
        for _ in range(counts[0]):
            delta, offset = uleb(offset); access, offset = uleb(offset); field_index += delta
            if field_index >= fields_count:
                raise ValueError('invalid DEX field index')
            field_base = fields_off + field_index * 8
            owner, kind, name = struct.unpack_from('<HHI', buf, field_base)
            if typename(owner) != descriptor:
                raise ValueError('DEX static field owner mismatch')
            static_fields.append((string(name), typename(kind), access))
        values = []
        if values_off:
            count, offset = uleb(values_off)
            if count > len(static_fields):
                raise ValueError('too many DEX static values')
            for _ in range(count):
                if offset >= len(buf):
                    raise ValueError('truncated DEX static value')
                tag = buf[offset]; offset += 1; kind, arg = tag & 31, tag >> 5
                if kind == 31:
                    if arg > 1:
                        raise ValueError('invalid DEX boolean')
                    values.append((kind, arg))
                elif kind == 30:
                    values.append((kind, None))
                elif kind in [0, 2, 3, 4, 6, 16, 17, 21, 22, 23, 24, 25, 26, 27]:
                    end = offset + arg + 1
                    if end > len(buf):
                        raise ValueError('truncated DEX scalar')
                    values.append((kind, int.from_bytes(buf[offset:end], 'little'))); offset = end
                else:
                    raise ValueError('unsupported BuildConfig static initializer')
        for index, (name, field_type, access) in enumerate(static_fields):
            if name == 'TTK_UNATTENDED_TEST':
                encoded = values[index] if index < len(values) else (31, 0)
                found.append({'class': descriptor, 'field': name, 'value': encoded == (31, 1),
                              'validBooleanConstant': field_type == 'Z' and access & 0x18 == 0x18 and encoded[0] == 31})
    return found


def elf_coverage(buf):
    """Exempt only coverage names backed by weak undefined ELF symbols."""
    layout = buf[4:6]
    if len(buf) < 52 or buf[:4] != b'\x7fELF' or layout not in (b'\x01\x01', b'\x01\x02', b'\x02\x01', b'\x02\x02'):
        raise ValueError('malformed native APK library')
    endian = '<' if layout[1] == 1 else '>'
    elf64 = layout[0] == 2
    header = struct.Struct(endian + ('40xQ10xHHH' if elf64 else '32xI10xHHH'))
    section = struct.Struct(endian + ('II16xQQI12xQ' if elf64 else 'II8xIII8xI'))
    symbol = struct.Struct(endian + ('IBxH16x' if elf64 else 'I8xBxH'))
    shoff, shwidth, shcount, shnames = header.unpack_from(buf)
    sections = []
    if shoff or shcount or shnames:
        if shoff < header.size or shwidth != section.size or shoff + shwidth > len(buf):
            raise ValueError('invalid ELF section table')
        first = section.unpack_from(buf, shoff)
        shcount = shcount or first[3]  # Extended section count in section zero.
        if not shcount or shoff + shwidth * shcount > len(buf):
            raise ValueError('ELF section table out of range')
        sections = [section.unpack_from(buf, shoff + i * shwidth) for i in range(shcount)]
        if shnames == 0xffff:  # SHN_XINDEX
            shnames = first[4]

    def string_table(index):
        if not 0 < index < len(sections) or sections[index][1] != 3:  # SHT_STRTAB
            raise ValueError('invalid ELF string table index')
        _, _, start, size, _, _ = sections[index]
        if not size or start + size > len(buf):
            raise ValueError('ELF string table out of range')
        return start, start + size

    def string_at(start, end):
        stop = buf.find(b'\0', start, end)
        if stop < 0:
            raise ValueError('unterminated ELF string')
        return buf[start:stop]

    signatures = {p for p in COVERAGE if not ELF_COVERAGE_SYMBOL.fullmatch(p) and p in buf}
    signatures.update(p for p in (b'.gcda', b'.profraw') if p in buf)
    if shnames:
        start, end = string_table(shnames)
        for name_offset, *_ in sections:
            name = string_at(start + name_offset, end)
            if name.startswith(b'.gcov') or b'__gcov' in name:
                signatures.add(name)

    if not ELF_COVERAGE_SYMBOL.search(buf):
        return sorted(s.decode(errors='replace') for s in signatures), []

    weak, nonweak = {}, set()
    for _, kind, start, size, link, width in sections:
        if kind not in (2, 11):  # SHT_SYMTAB, SHT_DYNSYM
            continue
        if width != symbol.size or size % width or start + size > len(buf):
            raise ValueError('invalid ELF symbol table')
        strings, end = string_table(link)
        for name_offset, info, index in symbol.iter_unpack(memoryview(buf)[start:start + size]):
            name_start = strings + name_offset
            if name_start >= end:
                raise ValueError('ELF symbol name out of range')
            if not ELF_COVERAGE_SYMBOL.match(buf, name_start, end):
                continue
            if info >> 4 == 2 and index == 0:  # STB_WEAK and SHN_UNDEF
                weak[name_start] = string_at(name_start, end)
            else:
                nonweak.add(name_start)

    # Match offsets, not spellings: another occurrence of the same name is not exempt.
    hooks = set()
    for match in ELF_COVERAGE_SYMBOL.finditer(buf):
        offset = match.start()
        if offset in weak and offset not in nonweak:
            hooks.add(weak[offset])
        else:
            signatures.add(match.group())
    return (sorted(s.decode(errors='replace') for s in signatures),
            sorted(h.decode(errors='replace') for h in hooks))


def check_coverage_reference(coverage, reference, sha256, bundle):
    coverage['reference'] = {'artifact': str(reference), 'sha256': sha256}
    refs = Path(__file__).with_name('dora-android-coverage-references.json')
    approved = json.loads(refs.read_text()).get(sha256)
    if not approved or approved['bundle'] != bundle:
        return 'UNAPPROVED_REFERENCE'
    coverage['reference']['bitsJobId'] = approved['bitsJobId']
    instrumented = coverage['instrumented']
    matches = set(approved['sdkNativeFiles'])
    if any(row['file'] not in matches or not re.fullmatch(r'lib/[^/]+/[^/]+\.so', row['file'])
           or any('jacoco' in signature.lower() for signature in row['signatures']) for row in instrumented):
        return 'NON_SDK_INSTRUMENTATION'
    try:
        # Hash and read the same regular file, reject symlinks and a reference
        # changed during verification. Never extract APK entries to disk.
        fd = os.open(reference, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as source:
            before = os.fstat(source.fileno())
            if not stat.S_ISREG(before.st_mode) or not 0 < before.st_size <= 1 << 30:
                return 'REFERENCE_UNVERIFIED'
            digest = hashlib.sha256()
            remaining = before.st_size
            while remaining:
                chunk = source.read(min(remaining, 1 << 20))
                if not chunk:
                    return 'REFERENCE_UNVERIFIED'
                remaining -= len(chunk)
                digest.update(chunk)
            if digest.hexdigest() != sha256:
                return 'REFERENCE_SHA256_MISMATCH'
            with zipfile.ZipFile(source) as archive:
                names = archive.namelist()
                if len(names) != len(set(names)) or manifest_metadata(archive.read('AndroidManifest.xml'))['bundle'] != bundle:
                    return 'REFERENCE_UNVERIFIED'
                for row in instrumented:
                    if row['file'] not in names:
                        continue
                    entry = archive.getinfo(row['file'])
                    if entry.is_dir() or entry.file_size > 1 << 30:
                        return 'REFERENCE_UNVERIFIED'
                    digest = hashlib.sha256()
                    with archive.open(entry) as member:
                        for chunk in iter(lambda: member.read(1 << 20), b''):
                            digest.update(chunk)
                    row['referenceSha256'] = digest.hexdigest()
            after = os.fstat(source.fileno())
            if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns):
                return 'REFERENCE_UNVERIFIED'
    except (OSError, zipfile.BadZipFile, KeyError, ValueError, struct.error):
        return 'REFERENCE_UNVERIFIED'
    if any(row['sha256'] != row.get('referenceSha256') for row in instrumented):
        return 'SDK_FILE_MISMATCH'
    if instrumented:
        coverage['status'] = 'sdk-instrumented-matching-approved'
    return None


def inspect(artifact, platform, markers, configs, expected_bundle=None, coverage_reference=None, cleanup_capability=False):
    report = {'schema': 1, 'platform': platform, 'artifact': str(artifact), 'passed': False,
              'marker': {'checked': False, 'passed': False, 'required': markers, 'found': {m: [] for m in markers}},
              'coverage': {'checked': False, 'passed': False, 'instrumented': [], 'weakUndefinedHooks': []},
              'androidBuildConfig': {'checked': False, 'passed': False, 'required': configs, 'fields': []}, 'codeFiles': []}
    digest = hashlib.sha256()
    report['sha256'] = None
    stream = None
    try:
        stream = artifact.open('rb')
        before = os.fstat(stream.fileno())
        for chunk in iter(lambda: stream.read(1 << 20), b''):
            digest.update(chunk)
        report['sha256'] = digest.hexdigest()
        with zipfile.ZipFile(stream) as archive:
            names = archive.namelist()
            if len(names) != len(set(names)):
                raise ValueError('duplicate ZIP paths')
            if platform == 'ios':
                infos = [n for n in names if re.fullmatch(r'Payload/[^/]+\.app/Info.plist', n)]
                if len(infos) != 1:
                    raise ValueError('expected one IPA application Info.plist')
                info = plistlib.loads(archive.read(infos[0]))
                metadata = {'bundle': info.get('CFBundleIdentifier'), 'version': info.get('CFBundleShortVersionString')}
            else:
                metadata = manifest_metadata(archive.read('AndroidManifest.xml'))
            report.update(metadata)
            if not metadata['version'] or not metadata['bundle'] or expected_bundle and metadata['bundle'] != expected_bundle:
                raise ValueError('package metadata/version/bundle mismatch')
            for info in archive.infolist():
                name = info.filename
                if info.is_dir():
                    continue
                if platform == 'ios':
                    # Provisioning profiles, certificates and signature directories are never opened.
                    if not name.startswith('Payload/') or '/_CodeSignature/' in name or Path(name).suffix.lower() in ['.mobileprovision', '.provision', '.provisionprofile', '.cer', '.crt', '.der', '.p12', '.pfx', '.p8', '.p7b', '.p7c', '.pem', '.key', '.keystore', '.jks']:
                        continue
                    with archive.open(info) as member:
                        if member.read(4) not in MACH:
                            continue
                    if info.file_size > 1 << 30:
                        raise ValueError('Mach-O exceeds inspection size limit')
                    buf = archive.read(info)
                    if len(buf) < 28:
                        raise ValueError('truncated Mach-O')
                else:
                    if not re.fullmatch(r'classes[0-9]*\.dex', name) and (cleanup_capability or not (name.startswith('lib/') and name.endswith('.so'))):
                        continue
                    if info.file_size > 1 << 30:
                        raise ValueError('APK code exceeds inspection size limit')
                    buf = archive.read(info)
                    if name.endswith('.dex'):
                        report['androidBuildConfig']['fields'] += [{**row, 'dex': name} for row in dex_flags(buf, configs)]
                report['codeFiles'].append(name)
                for marker in markers:
                    if marker.encode() in buf:
                        report['marker']['found'][marker].append(name)
                if cleanup_capability:
                    continue
                if platform == 'android' and name.endswith('.so'):
                    signatures, hooks = elf_coverage(buf)
                    if hooks and not signatures:
                        report['coverage']['weakUndefinedHooks'].append({'file': name, 'symbols': hooks})
                else:
                    signatures = [p.decode() for p in COVERAGE if p in buf]
                if signatures:
                    row = {'file': name, 'signatures': signatures}
                    if coverage_reference:
                        row['sha256'] = hashlib.sha256(buf).hexdigest()
                    report['coverage']['instrumented'].append(row)
            if not report['codeFiles']:
                raise ValueError('package contains no inspected code')
            coverage = report['coverage']
            if not cleanup_capability:
                coverage.update(checked=True, passed=not coverage['instrumented'])
            if coverage_reference:
                failure = check_coverage_reference(coverage, *coverage_reference, metadata['bundle'])
                coverage['passed'] = failure is None
                if failure:
                    coverage['failure'] = failure
            if platform == 'ios':
                report['marker'].update(checked=True, passed=bool(markers) and all(report['marker']['found'].values()))
                flag_ok = report['marker']['passed']
            else:
                fields = report['androidBuildConfig']['fields']
                flag_ok = bool(fields) and all(f['value'] and f['validBooleanConstant'] for f in fields) and set(configs) == {f['class'] for f in fields}
                report['androidBuildConfig'].update(checked=True, passed=flag_ok)
                report['marker'].update(checked=True, passed=not markers or all(report['marker']['found'].values()))
                flag_ok = flag_ok and report['marker']['passed']
            report['passed'] = flag_ok and (cleanup_capability or report['coverage']['passed'])
        after = os.fstat(stream.fileno())
        if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns):
            raise ValueError('package changed during inspection')
    except (OSError, ValueError, zipfile.BadZipFile, KeyError, struct.error, IndexError) as error:
        report['passed'] = False
        report['error'] = str(error)
    finally:
        if stream is not None:
            stream.close()
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--artifact', required=True, type=Path)
    parser.add_argument('--platform', required=True, choices=['ios', 'android'])
    parser.add_argument('--marker', action='append', default=[])
    parser.add_argument('--android-build-config', action='append')
    parser.add_argument('--report', type=Path)
    parser.add_argument('--cleanup-capability', action='store_true', help='verify only test-only cleanup capability and exact package digest')
    parser.add_argument('--expected-bundle')
    parser.add_argument('--coverage-reference', type=Path)
    parser.add_argument('--coverage-reference-sha')
    args = parser.parse_args()
    if not args.cleanup_capability and args.report is None:
        parser.error('--report is required')
    if args.cleanup_capability and (args.marker or args.coverage_reference is not None or args.coverage_reference_sha is not None):
        parser.error('--cleanup-capability uses fixed markers and does not inspect coverage')
    if args.cleanup_capability:
        args.marker = ['TTK_UNATTENDED_CLEANUP', *(['TTK_UNATTENDED_TEST'] if args.platform == 'ios' else [])]
    reference = None
    if args.coverage_reference is not None or args.coverage_reference_sha is not None:
        if (args.platform != 'android' or args.coverage_reference is None or not args.coverage_reference.is_absolute()
                or args.coverage_reference.suffix != '.apk' or not re.fullmatch(r'[a-f0-9]{64}', args.coverage_reference_sha or '')):
            parser.error('coverage requires an Android APK reference and its SHA-256')
        reference = (args.coverage_reference, args.coverage_reference_sha)
    result = inspect(args.artifact, args.platform, args.marker, args.android_build_config or [DEFAULT_CONFIG], args.expected_bundle,
                     reference, args.cleanup_capability)
    if args.report is not None:
        with args.report.open('x') as stream:
            json.dump(result, stream, indent=2); stream.write('\n')
    print(json.dumps({k: result[k] for k in ('passed', 'sha256')} if args.cleanup_capability else result))
