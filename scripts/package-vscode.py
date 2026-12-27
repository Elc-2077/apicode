"""离线构建最小 VSIX。只包含显式列出的扩展代码、说明和许可证。"""
import json
import sys
from pathlib import Path
from xml.sax.saxutils import escape
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]
EXT = ROOT / 'extensions' / 'vscode'


def package(out):
    manifest = json.loads((EXT / 'package.json').read_text(encoding='utf8'))
    if manifest['version'] != json.loads((ROOT / 'package.json').read_text(encoding='utf8'))['version']:
        raise ValueError('VS Code 和 CLI 版本不一致')
    data = {k: escape(str(v), {'"': '&quot;'}) for k, v in manifest.items()}
    data['engine'] = escape(manifest['engines']['vscode'])
    xml = """<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="zh-CN" Id="{name}" Version="{version}" Publisher="{publisher}" />
    <DisplayName>{displayName}</DisplayName>
    <Description xml:space="preserve">{description}</Description>
    <Categories>AI,Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{engine}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
      <Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="true" />
    </Properties>
    <License>extension/LICENSE.txt</License>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code" /></Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />
  </Assets>
</PackageManifest>
""".format(**data)
    types = """<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="vsixmanifest" ContentType="text/xml" />
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="js" ContentType="application/javascript" />
  <Default Extension="css" ContentType="text/css" />
  <Default Extension="html" ContentType="text/html" />
  <Default Extension="md" ContentType="text/markdown" />
  <Default Extension="txt" ContentType="text/plain" />
</Types>
"""
    files = {'extension.vsixmanifest': xml.encode(), '[Content_Types].xml': types.encode(),
             'extension/LICENSE.txt': (ROOT / 'LICENSE').read_bytes()}
    for name in ('package.json', 'extension.js', 'cli.js', 'review-model.js', 'README.md',
                 'sidebar.js', 'chat-session.js', 'chat-worker.js', 'cli-bridge.js', 'attachments.js',
                 'media/chat.html', 'media/chat.css', 'media/effort.js', 'media/input.js', 'media/top.js', 'media/effects.js', 'media/chat.js'):
        files['extension/' + name] = (EXT / name).read_bytes()
    out.mkdir(exist_ok=True, parents=True)
    dest = out / ('{name}-{version}.vsix'.format(**data))
    with ZipFile(dest, 'w') as archive:
        for name, payload in files.items():
            info = ZipInfo(name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, payload, compress_type=ZIP_DEFLATED)
    with ZipFile(dest) as archive:
        if archive.testzip() is not None:
            raise ValueError('VSIX 校验失败')
    print(dest)


if __name__ == '__main__':
    package(Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / 'dist')
