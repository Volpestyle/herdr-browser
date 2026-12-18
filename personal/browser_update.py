#!/usr/bin/env python3
"""Carry the personal native-browser patch across stable Herdr releases."""
from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import fcntl
import hashlib
import html
import io
import json
import os
from pathlib import Path
import plistlib
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
LOCAL = ROOT / '.local' / 'browser-updater'
APP = Path.home() / 'Applications' / 'Herdr Browser.app'
APP_HOME = Path.home() / '.config' / 'herdr-app-browser'
RELEASE_FEED = 'https://releases.herdr.dev/app/latest.json'
UPSTREAM = 'https://github.com/herdrdev/herdr-app.git'
ENGINE_FEED = 'https://crates.io/api/v1/crates/cef'
# Read-only release data for the Chromium freshness check (#705): the current stable
# Chrome for Mac, and the Chrome Releases posts that say how many security fixes each carried.
CHROME_STABLE_FEED = 'https://versionhistory.googleapis.com/v1/chrome/platforms/mac/channels/stable/versions?pageSize=1'
CHROME_RELEASES_FEED = 'https://chromereleases.googleblog.com/feeds/posts/default/-/Stable%20updates?alt=json&max-results=150'
UPDATE_COMMAND = 'herdr-browser-update check --force'
LABEL = 'dev.james.herdr-browser-updater'
FEATURE_PATHS = ['Cargo.toml', 'src/main.rs', 'src/model.rs', 'src/window.rs', 'src/window/pane_drag.rs', 'src/commands.rs', 'src/keys.rs', 'src/macos.rs', 'src/mods.rs', 'src/mods/render_tests.rs',
                 'src/browser.rs', 'src/browser', 'src/control.rs', 'src/links.rs', 'src/terminal.rs', 'src/vt.rs', 'src/hc.rs', 'src/spawn.rs', 'src/SKILL.md', 'defaults/AGENTS.md',
                 'defaults/mods/new-menu', 'defaults/mods/native-browser', 'defaults/mods/files', 'defaults/mods/pane', 'defaults/mods/sheet-pane', 'defaults/mods/spaces', 'defaults/mods/agents', 'defaults/mods/picker', 'defaults/mods/tabs', 'defaults/mods/sheet-tabs', 'defaults/mods/sheet-side', 'defaults/mods/menu', 'defaults/frame/palette', 'defaults/frame/settings',
                 'defaults/keys.macos.json',
                 'licenses/CEF.txt', 'licenses/marked.txt', 'licenses/inventory.json']
# Stock CEF has no H.264/AAC. This archive is the framework rebuilt on James's
# personal Mac with proprietary codecs; nothing fetches, uploads or hosts it.
# Each of his Macs archives that one framework itself, so each has its own digest.
CEF_FRAMEWORK = 'Chromium Embedded Framework.framework'
CEF_CODEC_VERSION = '158.0.7'
CEF_CODEC_SHA256 = (
    '81accfb1c9df2a0f9707094a3f1c1488e8b84ecc73c028db1fe662479316db66',  # personal Mac, where it was built
)
CEF_CODEC_ARCHIVE = Path.home() / 'cef-build' / f'cef-{CEF_CODEC_VERSION}-codecs-framework.tar.bz2'


def run(args, *, cwd=ROOT, env=None, capture=False, check=True):
    return subprocess.run([str(a) for a in args], cwd=cwd, env=env, check=check,
                          stdout=subprocess.PIPE if capture else sys.stdout,
                          stderr=subprocess.PIPE if capture else sys.stderr)


def build_step(args, *, cwd, env, output, timeout):
    """Bound an owned build process tree, including cargo's compiler/test children."""
    process = subprocess.Popen(args, cwd=cwd, env=env, stdout=output,
                               stderr=subprocess.STDOUT, start_new_session=True)
    try:
        code = process.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGTERM)
        try: process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL); process.wait()
        raise RuntimeError(f'Build step timed out after {timeout}s: {args}')
    if code: raise subprocess.CalledProcessError(code, args)


def git(*args, cwd=ROOT):
    return run(['git', *args], cwd=cwd, capture=True).stdout.decode().strip()


def read_json(path, default=None):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return {} if default is None else default


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(value, indent=2) + '\n')
    tmp.replace(path)


def stamp():
    return dt.datetime.now(dt.timezone.utc).isoformat()


def export_patch(root, base, paths):
    patch = run(['git', 'diff', '--binary', base, '--', *paths], cwd=root, capture=True).stdout
    files = git('ls-files', '--others', '--exclude-standard', '--', *paths, cwd=root).splitlines()
    for name in sorted(files):
        diff = run(['git', 'diff', '--no-index', '--binary', '--', '/dev/null', name], cwd=root, capture=True, check=False)
        if diff.returncode != 1:
            raise RuntimeError(f'Cannot export new source file {name}')
        patch += diff.stdout
    if not patch:
        raise RuntimeError('No browser changes to export')
    return patch


def snapshot(base=None):
    LOCAL.mkdir(parents=True, exist_ok=True)
    base_file = LOCAL / 'base'
    tracked_base = ROOT / 'personal/upstream-base'
    base = base or (tracked_base.read_text().strip() if tracked_base.exists() else
                    base_file.read_text().strip() if base_file.exists() else git('rev-parse', 'HEAD'))
    base = git('rev-parse', f'{base}^{{commit}}')
    patch = export_patch(ROOT, base, FEATURE_PATHS)
    (LOCAL / 'feature.patch').write_bytes(patch)
    base_file.write_text(base + '\n')
    print(f'Captured browser patch: {len(patch)} bytes, base {base[:12]}')


def stable_tag(tag):
    if not re.fullmatch(r'v\d+\.\d+\.\d+', tag):
        raise ValueError(f'Not a stable Herdr release tag: {tag!r}')
    return tuple(map(int, tag[1:].split('.')))


def latest_release(state, force=False):
    if not force and time.time() < state.get('next_check', 0):
        return None
    headers = {'Accept': 'application/json', 'User-Agent': 'herdr-browser-updater'}
    if state.get('etag') and not force:
        headers['If-None-Match'] = state['etag']
    request = urllib.request.Request(RELEASE_FEED, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            release = json.load(response)
            state['etag'] = response.headers.get('ETag')
    except urllib.error.HTTPError as error:
        if error.code != 304:
            raise
        state['next_check'] = time.time() + 6 * 60 * 60
        return None
    tag = 'v' + release['version']
    stable_tag(tag)
    if 'macos-aarch64' not in release.get('targets', {}):
        raise RuntimeError('The stable release does not support this Mac')
    state['next_check'] = time.time() + 6 * 60 * 60
    state['release_feed'] = RELEASE_FEED
    return tag


def zig_version(tree):
    ci = (tree / '.github/workflows/ci.yml').read_text()
    match = re.search(r'setup-zig@[^\n]+\n\s+with:\n\s+version:[ \t]*([^\n]+)', ci)
    if not match:
        raise RuntimeError('Cannot determine the upstream Zig version; toolchain needs review')
    value = match[1].strip()
    reference = re.fullmatch(r'\$\{\{\s*env\.([A-Z_]+)\s*\}\}', value)
    if reference:
        setting = re.search(r'(?m)^\s+' + re.escape(reference[1]) + r':[ \t]*([\d.]+)[ \t]*$', ci)
        value = setting[1] if setting else ''
    if not re.fullmatch(r'\d+\.\d+\.\d+', value):
        raise RuntimeError('Cannot determine the upstream Zig version; toolchain needs review')
    return value


def ensure_zig(tree):
    version = zig_version(tree)
    tools = Path.home() / '.local/share/herdr-browser/tools'
    name = f'zig-aarch64-macos-{version}'
    binary = tools / name / 'zig'
    if binary.exists():
        return binary
    tools.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen('https://ziglang.org/download/index.json', timeout=30) as response:
        info = json.load(response)[version]['aarch64-macos']
    if not info['tarball'].startswith('https://ziglang.org/'):
        raise RuntimeError('Unexpected Zig download origin')
    archive = tools / f'zig-{version}.tar.xz'
    with urllib.request.urlopen(info['tarball'], timeout=60) as response, archive.open('wb') as output:
        shutil.copyfileobj(response, output)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != info['shasum']:
        raise RuntimeError('Zig download checksum mismatch')
    with tarfile.open(archive) as tar:
        tar.extractall(tools, filter='data')
    if not binary.exists():
        raise RuntimeError('Zig archive did not contain the expected executable')
    return binary


def source_engine():
    lock = (ROOT / 'Cargo.lock').read_text()
    return re.search(r'\[\[package\]\]\nname = "cef"\nversion = "([^"]+)"', lock)[1]


def latest_engine(state, force=False):
    if not force and time.time() < state.get('next_engine_check', 0):
        return state.get('latest_engine', source_engine())
    request = urllib.request.Request(ENGINE_FEED, headers={'User-Agent': 'herdr-browser-updater'})
    with urllib.request.urlopen(request, timeout=30) as response:
        version = json.load(response)['crate']['max_stable_version']
    validate_engine(version)
    state.update(latest_engine=version, next_engine_check=time.time() + 6 * 60 * 60)
    return version


def validate_engine(version):
    if not re.fullmatch(r'\d+\.\d+\.\d+(?:\+\d+\.\d+\.\d+)?', version):
        raise ValueError(f'Not a stable CEF crate version: {version!r}')
    return tuple(map(int, re.split(r'[.+]', version)))


def engine_cef_version(version):
    validate_engine(version)
    return version.split('+', 1)[1] if '+' in version else version


def default_build_engine(state):
    """Keep a newer installed CEF engine instead of falling back to Cargo.lock."""
    engine = source_engine()
    installed = (state.get('installed') or {}).get('engine')
    if installed:
        try:
            if validate_engine(installed) > validate_engine(engine):
                return installed
        except ValueError:
            pass
    return engine


def assert_h264_preserved(state, *, engine=None, codecs=None, allow_stock=False):
    """Refuse to replace an installed H.264/AAC build with stock CEF unless --allow-stock is set."""
    if allow_stock:
        return
    installed = state.get('installed') or {}
    if installed.get('codecs', {}).get('h264') is not True:
        return
    installed_cef = installed.get('codecs', {}).get('cef') or installed.get('engine') or 'unknown'
    if codecs is not None:
        if codecs.get('h264') is not True:
            target_cef = codecs.get('cef') or (engine_cef_version(engine) if engine else 'unknown')
            raise RuntimeError(
                f'Refusing to replace an H.264/AAC install (CEF {installed_cef}) with stock CEF {target_cef}. '
                'Push a signed codec build from the build Mac via stage_push.py, or pass --allow-stock to override.'
            )
        return
    if engine is not None:
        target_cef = engine_cef_version(engine)
        if target_cef != CEF_CODEC_VERSION:
            raise RuntimeError(
                f'Refusing to replace an H.264/AAC install (CEF {installed_cef}) with stock CEF {target_cef} '
                f'(pinned codec build is {CEF_CODEC_VERSION}). '
                'Push a signed codec build from the build Mac via stage_push.py, or pass --allow-stock to override.'
            )
        if not CEF_CODEC_ARCHIVE.exists():
            raise RuntimeError(
                f'Refusing to replace an H.264/AAC install (CEF {installed_cef}) without the local codec archive '
                f'{CEF_CODEC_ARCHIVE}. Push a signed codec build via stage_push.py, or pass --allow-stock to override.'
            )


def pin_engine(tree, version):
    validate_engine(version)
    cargo = tree / 'Cargo.toml'
    text, count = re.subn(r'(?m)^(cef\s*=\s*\{\s*version\s*=\s*")[^"]*(")',
                         lambda m: m[1] + '=' + version + m[2], cargo.read_text())
    if count != 1: raise RuntimeError('Cannot locate the native Chromium dependency')
    # cef requires the cef-dll-sys of its own release; move an explicit pin with it.
    text = re.sub(r'(?m)^(cef-dll-sys\s*=\s*\{\s*version\s*=\s*")[^"]*(")',
                  lambda m: m[1] + '=' + version + m[2], text)
    cargo.write_text(text)


# Chromium's macOS permission and WebAuthn code can run even before a site
# completes sign-in. Keep these declarations on the app AND its helper bundles,
# matching cef-rs's macOS bundle contract. These strings do not grant access.
BROWSER_USAGE_DESCRIPTIONS = {
    'NSBluetoothAlwaysUsageDescription': 'Use Bluetooth to sign in to websites with a passkey on a nearby phone or security key.',
    'NSWebBrowserPublicKeyCredentialUsageDescription': 'Use passkeys to sign in to websites when you choose a passkey.',
    'NSCameraUsageDescription': 'Allow a website you approve to use your camera for calls or capture.',
    'NSMicrophoneUsageDescription': 'Allow a website you approve to use your microphone for calls or recording.',
}


def validate_browser_bundle(bundle):
    plists = [bundle / 'Contents/Info.plist']
    plists += sorted((bundle / 'Contents/Frameworks').glob('HerdrBrowser Helper*.app/Contents/Info.plist'))
    for path in plists:
        with path.open('rb') as source: info = plistlib.load(source)
        for key in BROWSER_USAGE_DESCRIPTIONS:
            if not isinstance(info.get(key), str) or not info[key].strip():
                raise RuntimeError(f'{path}: missing browser privacy declaration {key}')


def framework_cef_version(framework):
    with (framework / 'Resources/Info.plist').open('rb') as source: info = plistlib.load(source)
    return '.'.join(info['CFBundleShortVersionString'].split('.')[:3])


def install_cef_framework(stock, frameworks, *, stock_only=False):
    """Put the pinned codec framework in the bundle, or stock when CEF has moved past it.

    A codec framework only fits the CEF it was built from, and a Chromium security
    update outranks H.264, so a different CEF ships stock and says so. At the pinned
    version a missing or changed archive is an error: H.264 never disappears silently.
    Public releases pass stock_only=True to always ship stock CEF without proprietary codecs.
    """
    version = framework_cef_version(stock)
    if stock_only:
        shutil.copytree(stock, frameworks / stock.name, symlinks=True)
        return {'h264': False, 'cef': version, 'stock': True}
    if version != CEF_CODEC_VERSION:
        warning = (f'CEF {version} has no codec build (pinned {CEF_CODEC_VERSION}): this build uses stock '
                   'CEF, so H.264/AAC video will not play until the codec framework is rebuilt and repinned.')
        print(f'WARNING: {warning}', file=sys.stderr)
        shutil.copytree(stock, frameworks / stock.name, symlinks=True)
        return {'h264': False, 'cef': version, 'warning': warning}
    try:
        archive = CEF_CODEC_ARCHIVE.read_bytes()
    except FileNotFoundError:
        raise RuntimeError(f'Missing the CEF {version} codec framework: {CEF_CODEC_ARCHIVE}') from None
    digest = hashlib.sha256(archive).hexdigest()
    if digest not in CEF_CODEC_SHA256:
        raise RuntimeError(f'{CEF_CODEC_ARCHIVE}: sha256 {digest} is not the pinned {" or ".join(CEF_CODEC_SHA256)}')
    with tarfile.open(fileobj=io.BytesIO(archive), mode='r:bz2') as tar:
        # macOS tar stores xattrs as AppleDouble ._ entries; on disk they fail codesign --deep.
        tar.extractall(frameworks, members=[m for m in tar if not Path(m.name).name.startswith('._')])
    if framework_cef_version(frameworks / CEF_FRAMEWORK) != version:
        raise RuntimeError(f'{CEF_CODEC_ARCHIVE} does not hold CEF {version}')
    return {'h264': True, 'cef': version, 'sha256': digest}


def announce_codec_loss(warning):
    """Reach the owner from the background watcher, whose build output only goes to a log."""
    print(f'herdr-browser-update: WARNING: {warning}', file=sys.stderr)
    run(['/usr/bin/osascript', '-e', f'display notification {json.dumps(warning)} with title "Herdr Browser update"'],
        capture=True, check=False)


def codec_warning(state):
    """The H.264 loss, if any, of the build staged or running now."""
    builds = [state.get('pending'), state.get('installed')]
    return next((build['codecs']['warning'] for build in builds if build and 'warning' in build.get('codecs', {})), None)


RELEASE_ENTITLEMENTS = {
    'com.apple.security.cs.allow-jit': True,
    'com.apple.security.cs.allow-unsigned-executable-memory': True,
    'com.apple.security.device.audio-input': True,
    'com.apple.security.device.camera': True,
    'com.apple.security.automation.apple-events': True,
}
# Helpers never need AppleEvents or broad main-app permissions; GPU/Alerts need no JIT either.
HELPER_JIT_ENTITLEMENTS = {
    'com.apple.security.cs.allow-jit': True,
    'com.apple.security.cs.allow-unsigned-executable-memory': True,
}


def helper_entitlements_for(helper_app: Path, *, jit_entitlements: Path) -> Path | None:
    if '(GPU)' in helper_app.name or '(Alerts)' in helper_app.name:
        return None
    return jit_entitlements


def sign_bundle_inside_out(destination, identity, entitlements, *, hardened_runtime=True, timestamp=True, keychain=None,
                           helper_jit_entitlements=None):
    """Sign nested CEF libraries, helper apps, and finally the outer bundle for notarization."""
    base = ['/usr/bin/codesign', '--force']
    if hardened_runtime:
        base += ['--options', 'runtime']
    base += ['--timestamp' if timestamp else '--timestamp=none']
    if keychain:
        base += ['--keychain', str(keychain)]
    base += ['--sign', identity]

    frameworks = destination / 'Contents/Frameworks'
    cef_fw = frameworks / CEF_FRAMEWORK
    if cef_fw.is_dir():
        libraries = cef_fw / 'Libraries'
        if libraries.is_dir():
            for dylib in sorted(libraries.glob('*.dylib')):
                if not dylib.is_symlink():
                    run([*base, dylib])
        helpers_dir = cef_fw / 'Helpers'
        if helpers_dir.is_dir():
            for item in sorted(helpers_dir.iterdir()):
                if item.is_file() and not item.is_symlink():
                    run([*base, item])
        run([*base, cef_fw])

    jit_plist = helper_jit_entitlements or entitlements
    for helper_app in sorted(frameworks.glob('HerdrBrowser Helper*.app')):
        helper_ent = helper_entitlements_for(helper_app, jit_entitlements=jit_plist)
        if helper_ent is not None:
            run([*base, '--entitlements', helper_ent, helper_app])
        else:
            run([*base, helper_app])

    run([*base, '--entitlements', entitlements, destination])


def package(binary, destination, version, source, patch_hash, *,
            bundle_id="dev.james.herdr-browser", stock_only=False,
            sign_identity=None, hardened_runtime=None, timestamp=False,
            keychain=None, entitlements_dict=None):
    macos = destination / 'Contents/MacOS'
    resources = destination / 'Contents/Resources'
    macos.mkdir(parents=True)
    resources.mkdir(parents=True)
    shutil.copy2(binary, macos / 'HerdrBrowser')
    shutil.copy2(source / 'assets/icons/Herdr.icns', resources / 'Herdr.icns')
    for name in ['LICENSE', 'THIRD-PARTY-NOTICES']:
        shutil.copy2(source / name, resources / name)
    opener_script = source / 'personal/browser_open.py'
    if not opener_script.is_file():
        opener_script = ROOT / 'personal/browser_open.py'
    if opener_script.is_file():
        shutil.copy2(opener_script, resources / 'browser_open.py')
        (resources / 'browser_open.py').chmod(0o755)
    helper = binary.parent / 'herdr-browser-helper'
    cef_environment = os.environ.copy()
    cef_environment.setdefault('CEF_PATH', str(Path.home() / '.local/share/herdr-browser/cef'))
    cef_dir = Path(run([helper, '--print-cef-path'], env=cef_environment, capture=True).stdout.decode().strip())
    credits = cef_dir / 'CREDITS.html'
    if credits.exists(): shutil.copy2(credits, resources / 'Chromium-Credits.html')
    frameworks = destination / 'Contents/Frameworks'
    frameworks.mkdir()
    framework = cef_dir / CEF_FRAMEWORK
    if not framework.is_dir(): framework = cef_dir / 'Release' / CEF_FRAMEWORK
    codecs = install_cef_framework(framework, frameworks, stock_only=stock_only)
    for role in ['', ' (GPU)', ' (Renderer)', ' (Plugin)', ' (Alerts)']:
        name = 'HerdrBrowser Helper' + role
        contents = frameworks / f'{name}.app/Contents'
        (contents / 'MacOS').mkdir(parents=True)
        shutil.copy2(helper, contents / 'MacOS' / name)
        helper_info = {'CFBundleExecutable': name, 'CFBundleName': name,
                       'CFBundleIdentifier': bundle_id + '.helper' + role.replace(' (', '.').replace(')', '').lower(),
                       'CFBundleVersion': version, 'CFBundlePackageType': 'APPL', 'LSUIElement': True}
        helper_info.update(BROWSER_USAGE_DESCRIPTIONS)
        with (contents / 'Info.plist').open('wb') as output: plistlib.dump(helper_info, output)
    info = {
        'CFBundleExecutable': 'HerdrBrowser', 'CFBundleIdentifier': bundle_id,
        'CFBundleName': 'Herdr Browser', 'CFBundleDisplayName': 'Herdr Browser',
        'CFBundleIconFile': 'Herdr', 'CFBundlePackageType': 'APPL',
        'CFBundleShortVersionString': version, 'CFBundleVersion': version,
        'NSPrincipalClass': 'NSApplication', 'NSHighResolutionCapable': True,
        'NSSupportsAutomaticGraphicsSwitching': True,
        'LSEnvironment': {'HERDR_APP_HOME': '~/.config/herdr-app-browser'},
        'HerdrBrowserPatch': patch_hash,
    }
    if bundle_id != 'dev.james.herdr-browser.preview':
        info['CFBundleURLTypes'] = [
            {
                'CFBundleURLName': 'Web site URL',
                'CFBundleURLSchemes': ['http', 'https'],
            },
        ]
        info['CFBundleDocumentTypes'] = [
            {
                'CFBundleTypeName': 'HTML document',
                'CFBundleTypeRole': 'Viewer',
                'LSItemContentTypes': ['public.html', 'public.xhtml'],
                'LSHandlerRank': 'Alternate',
            },
        ]
    info.update(BROWSER_USAGE_DESCRIPTIONS)
    with (destination / 'Contents/Info.plist').open('wb') as output:
        plistlib.dump(info, output)
    validate_browser_bundle(destination)
    if sign_identity is not None:
        identity = sign_identity
    else:
        identity_file = LOCAL / 'signing_identity'
        if bundle_id == 'dev.james.herdr-browser' and not identity_file.exists():
            raise RuntimeError('Configure a stable personal signing identity before packaging automatic updates')
        identity = identity_file.read_text().strip() if identity_file.exists() else '-'
    use_hardened = (identity != '-') if hardened_runtime is None else hardened_runtime
    entitlements = destination.parent / 'chromium-entitlements.plist'
    entitlements_payload = entitlements_dict if entitlements_dict is not None else (
        RELEASE_ENTITLEMENTS if use_hardened else {'com.apple.security.cs.allow-jit': True}
    )
    with entitlements.open('wb') as output:
        plistlib.dump(entitlements_payload, output)
    helper_jit_entitlements = destination.parent / 'chromium-helper-jit-entitlements.plist'
    with helper_jit_entitlements.open('wb') as output:
        plistlib.dump(HELPER_JIT_ENTITLEMENTS if use_hardened else {'com.apple.security.cs.allow-jit': True}, output)
    if use_hardened or timestamp or keychain:
        sign_bundle_inside_out(destination, identity, entitlements,
                               hardened_runtime=use_hardened, timestamp=timestamp, keychain=keychain,
                               helper_jit_entitlements=helper_jit_entitlements)
    else:
        run(['/usr/bin/codesign', '--force', '--deep', '--sign', identity, '--timestamp=none', '--entitlements', entitlements, destination])
    run(['/usr/bin/codesign', '--verify', '--deep', '--strict', destination])
    listing = run([macos / 'HerdrBrowser', 'commands'], capture=True).stdout
    commands = {item['name'] for item in json.loads(listing)}
    if not {'browser.open', 'browser.navigate', 'browser.inspect'} <= commands:
        raise RuntimeError('Candidate is missing the native browser commands')
    return codecs


def build_candidate(tag, state, *, force=False, engine=None, allow_stock=False):
    stable_tag(tag)
    engine = engine or default_build_engine(state)
    validate_engine(engine)
    patch = LOCAL / 'feature.patch'
    if not patch.exists():
        raise RuntimeError('Run snapshot to capture the reviewed native-browser patch first')
    patch_hash = hashlib.sha256(patch.read_bytes()).hexdigest()
    key = f'{tag}-{patch_hash[:12]}-cef{engine}'
    if not force and state.get('held_key') == key:
        print('Keeping the rollback version until a different update is available.')
        return
    installed = state.get('installed', {})
    if not force and installed.get('tag') == tag and installed.get('patch') == patch_hash and installed.get('engine') == engine:
        return
    # A validated candidate waits for the app to close; the watcher must not rebuild it every run.
    pending = state.get('pending') or {}
    if (not force and (pending.get('tag'), pending.get('patch'), pending.get('engine')) == (tag, patch_hash, engine)
            and Path(pending.get('bundle', '')).is_dir()):
        return
    if not force and state.get('failed_key') == key:
        print(f'{key} already failed; keeping the installed version (see status/log).')
        return
    if not force and installed.get('tag') and stable_tag(tag) < stable_tag(installed['tag']):
        raise RuntimeError('Refusing an automatic downgrade')
    if not force and installed.get('engine') and validate_engine(engine) < validate_engine(installed['engine']):
        raise RuntimeError('Refusing an automatic Chromium downgrade')
    assert_h264_preserved(state, engine=engine, allow_stock=allow_stock)
    build_root = LOCAL / 'builds' / f'{key}-{time.time_ns()}'
    tree = build_root / 'source'
    build_root.mkdir(parents=True)
    logfile = build_root / 'build.log'
    state.update(status='building', target=tag, log=str(logfile), checked=stamp(), error=None)
    write_json(LOCAL / 'state.json', state)
    try:
        with logfile.open('a', buffering=1) as log, contextlib.redirect_stdout(log), contextlib.redirect_stderr(log):
            # origin is James's fork on a fresh clone; release tags always come
            # from the official project, independently of local remote names.
            run(['git', 'fetch', '--no-tags', UPSTREAM, f'refs/tags/{tag}:refs/tags/{tag}'])
            commit = git('rev-parse', f'refs/tags/{tag}^{{commit}}')
            run(['git', 'worktree', 'add', '--detach', tree, commit])
            run(['git', 'apply', '--check', patch], cwd=tree)
            run(['git', 'apply', patch], cwd=tree)
            pin_engine(tree, engine)
            run(['git', 'submodule', 'update', '--init', '--depth', '1'], cwd=tree)
            environment = os.environ.copy()
            environment.pop('HERDR_APP_RELEASE', None)
            environment['ZIG'] = str(ensure_zig(tree))
            environment['CARGO_TARGET_DIR'] = str(ROOT / 'target')
            environment['CEF_PATH'] = str(Path.home() / '.local/share/herdr-browser/cef')
            # xcrun can pick a Command Line Tools SDK newer than the selected Xcode's linker.
            developer = Path(run(['xcode-select', '-p'], capture=True).stdout.decode().strip())
            sdk = developer / 'Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk'
            if sdk.exists(): environment.setdefault('SDKROOT', str(sdk))
            # Cargo preserves upstream's lockfile and resolves only what the patch adds.
            with logfile.open('a', buffering=1) as child_log:
                build_step(['cargo', 'build', '--release', '--bins'], cwd=tree, env=environment,
                           output=child_log, timeout=1800)
                build_step(['cargo', 'test', '--locked', '--bin', 'herdr-app', '--no-run'], cwd=tree, env=environment,
                           output=child_log, timeout=1800)
                # 792 tests run serially (--test-threads=1) now exceed 120 s on a busy Mac.
                build_step(['cargo', 'test', '--locked', '--bin', 'herdr-app', '--', '--test-threads=1'], cwd=tree, env=environment,
                           output=child_log, timeout=600)
                about = ROOT / '.local/tools/cargo-about/cargo-about'
                if about.exists(): environment['CARGO_ABOUT'] = str(about)
                # 13 s at normal priority; 177 s was measured at the watcher's background
                # priority on a busy Mac, so 120 s failed every engine update it tried.
                build_step(['bun', 'scripts/notices.ts'], cwd=tree, env=environment,
                           output=child_log, timeout=900)
            candidate = build_root / 'Herdr Browser.app'
            codecs = package(ROOT / 'target/release/herdr-app', candidate, tag[1:], tree, patch_hash)
            assert_h264_preserved(state, engine=engine, codecs=codecs, allow_stock=allow_stock)
        state.update(status='staged', pending={'bundle': str(candidate), 'tag': tag,
                     'commit': commit, 'patch': patch_hash, 'engine': engine, 'codecs': codecs, 'built': stamp()}, failed_key=None, error=None)
    except Exception as error:
        state.update(status='failed', failed_key=key, error=str(error))
        write_json(LOCAL / 'state.json', state)
        raise
    write_json(LOCAL / 'state.json', state)
    if 'warning' in codecs: announce_codec_loss(codecs['warning'])


def app_running(app=APP):
    executable = str(app / 'Contents/MacOS/HerdrBrowser')
    output = run(['/bin/ps', '-axo', 'comm='], capture=True).stdout.decode()
    return any(line.strip() == executable for line in output.splitlines())


def promote(candidate, app=APP, *, running=app_running):
    if running(app):
        return False
    app.parent.mkdir(parents=True, exist_ok=True)
    incoming = app.with_name(app.name + '.incoming.noindex')
    previous = app.with_name(app.name + '.previous.noindex')
    if incoming.exists():
        shutil.rmtree(incoming)
    shutil.copytree(candidate, incoming)
    # The bundle copy can take time; check again at the promotion boundary.
    if running(app):
        shutil.rmtree(incoming)
        return False
    if previous.exists():
        shutil.rmtree(previous)
    had_app = app.exists()
    if had_app:
        app.rename(previous)
    try:
        incoming.rename(app)
    except Exception:
        if had_app:
            previous.rename(app)
        raise
    return True


def verify_candidate_signature(candidate, *, app=APP):
    cmd = ['/usr/bin/codesign', '--verify', '--deep', '--strict']
    if app.is_dir():
        probe = subprocess.run(['/usr/bin/codesign', '-dr', '-', str(app)], capture_output=True, text=True, check=False)
        combined = (probe.stdout or '') + '\n' + (probe.stderr or '')
        for line in combined.splitlines():
            if line.startswith('designated => '):
                req = line.removeprefix('designated => ').strip()
                if req and 'cdhash ' not in req:
                    cmd += ['-R', req if req.startswith('=') else f'={req}']
                break
    cmd.append(candidate)
    run(cmd)


def sync_dotfiles(dotfiles=None, *, app_home=None):
    """Best-effort fast-forward pull of ~/dotfiles and reapply Herdr Browser settings."""
    root = Path(dotfiles) if dotfiles is not None else Path.home() / 'dotfiles'
    setup = root / 'scripts/herdr-browser-setup.py'
    if not setup.is_file():
        return False
    if (root / '.git').exists():
        try:
            pull = subprocess.run(
                ['git', '-C', str(root), 'pull', '--ff-only'],
                capture_output=True, text=True, check=False, timeout=15,
            )
            if pull.returncode != 0:
                detail = (pull.stderr or pull.stdout or '').strip()
                print(f'herdr-browser-update: dotfiles pull skipped: {detail}', file=sys.stderr)
        except Exception as error:
            print(f'herdr-browser-update: dotfiles pull skipped: {error}', file=sys.stderr)
    cmd = [sys.executable, str(setup), '--apply']
    target_home = app_home if app_home is not None else (
        APP_HOME if APP_HOME != Path.home() / '.config/herdr-app-browser' else None
    )
    if target_home is not None:
        cmd += ['--home', str(target_home)]
    try:
        applied = subprocess.run(cmd, capture_output=True, text=True, check=False, timeout=30)
        if applied.returncode != 0:
            detail = (applied.stderr or applied.stdout or '').strip()
            print(f'herdr-browser-update: dotfiles setup failed: {detail}', file=sys.stderr)
            return False
        for line in (applied.stdout or '').splitlines():
            if line.startswith('Applied: '):
                print(line)
        return True
    except Exception as error:
        print(f'herdr-browser-update: dotfiles setup failed: {error}', file=sys.stderr)
        return False


def install_pending(state, *, allow_stock=False, sync_dotfiles_enabled=True):
    pending = state.get('pending')
    if not pending:
        return False
    candidate = Path(pending['bundle'])
    verify_candidate_signature(candidate)
    if isinstance(pending.get('codecs'), dict):
        assert_h264_preserved(state, engine=pending.get('engine'), codecs=pending['codecs'], allow_stock=allow_stock)
    migrate_config()
    if not promote(candidate, APP):
        state['status'] = 'staged'
        print('Validated update is staged; the working app stays in place until it closes.')
        write_json(LOCAL / 'state.json', state)
        return False
    state['previous'] = state.get('installed')
    state['installed'] = pending
    state['pending'] = None
    state['status'] = 'installed'
    write_json(LOCAL / 'state.json', state)
    write_launchers()
    if sync_dotfiles_enabled:
        sync_dotfiles()
    print(f'Installed Herdr Browser {pending["tag"]}')
    return True


def restart_and_install(state, *, app=APP, launcher=None, running=app_running, timeout=15,
                        allow_stock=False, sync_dotfiles_enabled=True):
    pending = state.get('pending')
    if not pending:
        print('No staged update to apply.')
        return False
    candidate = Path(pending['bundle'])
    verify_candidate_signature(candidate, app=app)
    if isinstance(pending.get('codecs'), dict):
        assert_h264_preserved(state, engine=pending.get('engine'), codecs=pending['codecs'], allow_stock=allow_stock)
    launcher_path = Path(launcher or Path.home() / '.local/bin/herdr-browser')
    was_running = running(app)
    if was_running:
        if launcher_path.is_file():
            run([launcher_path, 'do', 'app.quit'], capture=True, check=False)
        deadline = time.monotonic() + timeout
        while running(app):
            if time.monotonic() >= deadline:
                raise RuntimeError('Herdr Browser did not exit in time; quit it manually and run herdr-browser-update install.')
            time.sleep(.1)
    install_kwargs = {}
    if allow_stock:
        install_kwargs['allow_stock'] = True
    if not sync_dotfiles_enabled:
        install_kwargs['sync_dotfiles_enabled'] = False
    install_pending(state, **install_kwargs)
    if was_running:
        env = {k: v for k, v in os.environ.items() if k not in ('NO_COLOR', 'FORCE_COLOR')}
        run(['/usr/bin/open', app], env=env)
    return True


def migrate_config(source=None, destination=None):
    """Copy the existing appearance once; future updates preserve personal edits."""
    source = source or Path.home() / '.config/herdr-app'
    destination = destination or APP_HOME
    if destination.exists():
        return
    destination.mkdir(parents=True)
    for name in ['settings.json', 'keys.json', 'shared.json', 'window.json', 'view.json',
                 'installed.json', 'seen.json', 'layouts', 'mods', 'themes', 'icons', 'data']:
        item = source / name
        if item.is_dir(): shutil.copytree(item, destination / name)
        elif item.is_file(): shutil.copy2(item, destination / name)
    # James's existing Ghostty layout points at this personal menu clone.
    menu = destination / 'mods/new-menu-browser/main.js'
    if menu.exists():
        text = menu.read_text()
        text = text.replace('run("tab.new", { name: "Browser", space: space?.id, argv: ["/Users/james/.local/bin/terminal-browser"] })',
                            'run("browser.open", { space: space?.id })')
        text = text.replace('space?.machine ? "local only" : "", !space?.machine)', '"", true)')
        menu.write_text(text)


def write_launchers():
    folder = Path.home() / '.local/bin'
    folder.mkdir(parents=True, exist_ok=True)
    launcher = folder / 'herdr-browser'
    launcher.write_text('#!/bin/sh\nexport HERDR_APP_HOME=' + shlex.quote(str(APP_HOME)) + '\nexec ' +
                        shlex.quote(str(APP / 'Contents/MacOS/HerdrBrowser')) + ' "$@"\n')
    launcher.chmod(0o755)
    opener = folder / 'herdr-browser-open'
    opener.write_text('#!/bin/sh\nexec ' + shlex.join([sys.executable, str(ROOT / 'personal/browser_open.py'),
                      '--launcher', str(launcher), '--app', str(APP), '--']) + ' "$@"\n')
    opener.chmod(0o755)
    updater = folder / 'herdr-browser-update'
    updater.write_text('#!/bin/sh\nexec ' + shlex.join([sys.executable, str(Path(__file__).resolve())]) + ' "$@"\n')
    updater.chmod(0o755)


def enable_watcher():
    write_launchers()
    agent = Path.home() / 'Library/LaunchAgents' / f'{LABEL}.plist'
    agent.parent.mkdir(parents=True, exist_ok=True)
    # Background watcher checks feeds and installs already-staged verified builds,
    # notifying on new upstream/CEF releases without unattended compilation or auto-signing.
    info = {'Label': LABEL, 'ProgramArguments': [sys.executable, str(Path(__file__).resolve()), 'check', '--notify-only'],
            'StartInterval': 900, 'RunAtLoad': True, 'ProcessType': 'Background',
            'LowPriorityIO': True, 'Nice': 10,
            'EnvironmentVariables': {'PATH': f'{Path.home()}/.cargo/bin:{Path.home()}/.local/bin:/opt/homebrew/bin:/usr/bin:/bin'},
            'StandardOutPath': str(LOCAL / 'watcher.log'), 'StandardErrorPath': str(LOCAL / 'watcher.log')}
    with agent.open('wb') as output:
        plistlib.dump(info, output)
    loaded = run(['launchctl', 'print', f'gui/{os.getuid()}/{LABEL}'], capture=True, check=False).returncode == 0
    if not loaded:
        run(['launchctl', 'bootstrap', f'gui/{os.getuid()}', agent])
    print(f'Watching stable releases every six hours (notify-only); staged updates are checked every 15 minutes.\n{agent}')


def chrome_version(text):
    """A dotted four-part Chrome version as a comparable tuple."""
    parts = text.split('.')
    if len(parts) != 4 or not all(part.isdigit() for part in parts):
        raise ValueError(f'Not a Chrome version: {text!r}')
    return tuple(map(int, parts))


def embedded_chromium(app=APP):
    """The Chromium version inside an app's CEF framework, read from the bundle only.

    CEF's own Info.plist carries CEF's version and the Chromium branch; the full
    Chromium version is in the framework binary as that branch's version string.
    """
    framework = app / 'Contents/Frameworks/Chromium Embedded Framework.framework'
    try:
        with (framework / 'Resources/Info.plist').open('rb') as source: info = plistlib.load(source)
    except FileNotFoundError:
        return None
    branch = re.search(r'branch-heads/(\d+)', str(info.get('SCMRevision', '')))
    if not branch: raise RuntimeError('The embedded Chromium branch is unreadable')
    pattern = re.compile(rb'(?<![\d.])(\d{2,3})\.0\.' + branch[1].encode() + rb'\.(\d{1,4})(?![\d.])')
    seen = {}
    with (framework / 'Chromium Embedded Framework').open('rb') as binary:
        tail = b''
        while chunk := binary.read(8 << 20):
            window = tail + chunk
            for match in pattern.finditer(window):
                # Matches wholly inside the carried-over tail were counted with the previous chunk.
                if match.end() > len(tail):
                    version = f'{match[1].decode()}.0.{branch[1]}.{match[2].decode()}'
                    seen[version] = seen.get(version, 0) + 1
            tail = window[-32:]
    if not seen: raise RuntimeError('The embedded Chromium version is unreadable')
    return max(seen, key=lambda version: (seen[version], chrome_version(version)))


def fetch_json(url):
    request = urllib.request.Request(url, headers={'User-Agent': 'herdr-browser-updater'})
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)


def security_releases(feed):
    """Desktop stable updates as (versions, security fixes) from the Chrome Releases feed."""
    releases = []
    for entry in feed.get('feed', {}).get('entry', []):
        title = entry.get('title', {}).get('$t', '')
        if 'Desktop' not in title: continue
        text = re.sub(r'\s+', ' ', re.sub(r'<[^>]+>', ' ', html.unescape(entry.get('content', {}).get('$t', ''))))
        versions = set()
        for base, suffixes in re.findall(r'(\d+\.\d+\.\d+\.\d+)((?:/\.\d+)*)', text):
            versions.add(chrome_version(base))
            prefix = base.rsplit('.', 1)[0]
            for build in re.findall(r'/\.(\d+)', suffixes): versions.add(chrome_version(f'{prefix}.{build}'))
        if not versions: continue
        count = re.search(r'includes (\d+|an?|one) security fix', text)
        fixes = 0 if not count else (int(count[1]) if count[1].isdigit() else 1)
        releases.append((sorted(versions), fixes))
    return releases


def chromium_status(app=None, fetch=None):
    """Read-only: how far the embedded Chromium is behind stable Chrome in security releases.

    Never updates, builds or deletes anything; an unreadable feed is reported, not raised.
    """
    app, fetch = app or APP, fetch or fetch_json
    try:
        embedded = embedded_chromium(app)
    except (OSError, RuntimeError, ValueError, plistlib.InvalidFileException) as error:
        return {'installed': True, 'error': f'Embedded Chromium unreadable: {error}'}
    if embedded is None: return {'installed': False}
    result = {'installed': True, 'embedded': embedded, 'update': UPDATE_COMMAND}
    try:
        stable = fetch(CHROME_STABLE_FEED)['versions'][0]['version']
        chrome_version(stable)
        releases = security_releases(fetch(CHROME_RELEASES_FEED))
    except Exception as error:
        return {**result, 'error': f'Stable Chrome release data unavailable: {error}'}
    current = chrome_version(embedded)
    # A post's versions are one release built per platform: a build carrying any of them has its fixes.
    newer = [(versions, fixes) for versions, fixes in releases if fixes and versions[0] > current]
    oldest = min((versions[0] for versions, _ in releases), default=None)
    result.update(
        stable=stable,
        upToDate=current >= chrome_version(stable),
        securityReleasesBehind=len(newer),
        securityFixesBehind=sum(fixes for _, fixes in newer),
        # The feed reaches back only so far: an older build may be further behind than counted.
        atLeast=oldest is None or current < oldest,
        checked=stamp(),
    )
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['snapshot', 'build', 'check', 'install', 'restart', 'status', 'enable', 'rollback'])
    parser.add_argument('--tag')
    parser.add_argument('--base')
    parser.add_argument('--engine', help='Pinned stable CEF crate version for a manual build')
    parser.add_argument('--force', action='store_true')
    parser.add_argument('--allow-stock', action='store_true',
                        help='Allow replacing an installed H.264/AAC build with stock CEF')
    parser.add_argument('--no-dotfiles', action='store_true',
                        help='Skip pulling ~/dotfiles and running herdr-browser-setup.py on install/restart')
    parser.add_argument('--notify-only', action='store_true',
                        help='Check feeds and install already-staged builds without unattended cargo builds')
    args = parser.parse_args()
    if args.command == 'status':
        # Read-only, so it answers even while an update holds the lock.
        state = read_json(LOCAL / 'state.json')
        state['chromium'] = chromium_status()
        state['codec_warning'] = codec_warning(state)
        print(json.dumps(state, indent=2))
        return 0
    LOCAL.mkdir(parents=True, exist_ok=True)
    with (LOCAL / 'lock').open('w') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print('An update is already in progress.')
            return 0
        state = read_json(LOCAL / 'state.json')
        if args.command == 'snapshot': snapshot(args.base)
        elif args.command == 'enable': enable_watcher()
        elif args.command == 'rollback':
            previous = APP.with_name(APP.name + '.previous.noindex')
            if not previous.exists(): raise RuntimeError('No previous app is available')
            if app_running(): raise RuntimeError('Close Herdr Browser before rolling back')
            spare = APP.with_name(APP.name + '.rollback.noindex')
            if spare.exists(): shutil.rmtree(spare)
            current = state.get('installed', {})
            state['held_key'] = f'{current.get("tag")}-{current.get("patch", "")[:12]}-cef{current.get("engine")}'
            APP.rename(spare); previous.rename(APP); spare.rename(previous)
            state['installed'], state['previous'] = state.get('previous'), state.get('installed')
            state['status'] = 'rolled_back'; write_json(LOCAL / 'state.json', state)
        elif args.command == 'install':
            promoted = install_pending(state, allow_stock=args.allow_stock, sync_dotfiles_enabled=not args.no_dotfiles)
            if not promoted and not args.no_dotfiles:
                sync_dotfiles()
            write_launchers()
        elif args.command == 'restart':
            applied = restart_and_install(state, allow_stock=args.allow_stock, sync_dotfiles_enabled=not args.no_dotfiles)
            if not applied and not args.no_dotfiles:
                sync_dotfiles()
        else:
            install_pending(state, allow_stock=args.allow_stock, sync_dotfiles_enabled=not args.no_dotfiles)
            tag = args.tag or latest_release(state, force=args.force)
            engine = args.engine or (latest_engine(state, force=args.force) if args.command == 'check' else default_build_engine(state))
            if not tag and state.get('installed', {}).get('engine') != engine:
                tag = state.get('installed', {}).get('tag')
            if args.notify_only:
                if tag:
                    installed = state.get('installed', {})
                    if installed.get('tag') != tag or installed.get('engine') != engine:
                        notice = f'Herdr Browser update available ({tag}, CEF {engine}); run: {UPDATE_COMMAND}'
                        if state.get('notified_available') != f'{tag}-cef{engine}':
                            state['notified_available'] = f'{tag}-cef{engine}'
                            announce_codec_loss(notice)
                write_json(LOCAL / 'state.json', state)
                return 0
            write_json(LOCAL / 'state.json', state)
            if tag: build_candidate(tag, state, force=args.force, engine=engine, allow_stock=args.allow_stock)
            if args.command == 'check': install_pending(state, allow_stock=args.allow_stock, sync_dotfiles_enabled=not args.no_dotfiles)
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception as error:
        print(f'herdr-browser-update: {error}', file=sys.stderr)
        raise SystemExit(1)
