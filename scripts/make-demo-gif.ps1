param(
  [string]$OutDir = "demo-frames",
  [int]$Fps = 8,
  [double]$Duration = 15,
  [int]$W = 800,
  [int]$H = 450
)
# 渲染 15 秒 apicode 终端演示动画的逐帧 PNG（供 scripts/make-demo-gif.js 编码为 docs/demo.gif）
Add-Type -AssemblyName System.Drawing
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$cBg     = [System.Drawing.Color]::FromArgb(13,17,23)
$cPanel  = [System.Drawing.Color]::FromArgb(22,27,34)
$cText   = [System.Drawing.Color]::FromArgb(230,237,243)
$cDim    = [System.Drawing.Color]::FromArgb(139,148,158)
$cGreen  = [System.Drawing.Color]::FromArgb(63,185,80)
$cBlue   = [System.Drawing.Color]::FromArgb(88,166,255)
$cYellow = [System.Drawing.Color]::FromArgb(210,153,34)
$cRed    = [System.Drawing.Color]::FromArgb(248,81,73)
$cCyan   = [System.Drawing.Color]::FromArgb(57,197,207)
$cPurple = [System.Drawing.Color]::FromArgb(188,140,255)
$cBorder = [System.Drawing.Color]::FromArgb(48,54,61)
$cLgreen = [System.Drawing.Color]::FromArgb(126,231,135)

$fMono = New-Object System.Drawing.Font("Consolas", 15, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$fBold = New-Object System.Drawing.Font("Consolas", 15, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$fSmall = New-Object System.Drawing.Font("Consolas", 12, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$fTitle = New-Object System.Drawing.Font("Consolas", 16, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)

function Typed([string]$text, [double]$t, [double]$start, [double]$rate) {
  if ($t -lt $start) { return "" }
  $n = [int](($t - $start) * $rate)
  if ($n -ge $text.Length) { return $text }
  return $text.Substring(0, $n)
}

$promptText = "修复 parseArgs 对 --key=value 的解析"
$secondText = 'git commit -m "fix: parse --key=value"'
$spin = "|/-\"

$total = [int]($Fps * $Duration)
for ($i = 0; $i -lt $total; $i++) {
  $t = $i / $Fps
  $bmp = New-Object System.Drawing.Bitmap $W, $H
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::SingleBitPerPixelGridFit
  $g.Clear($cBg)

  # 顶部标题栏
  $g.FillRectangle((New-Object System.Drawing.SolidBrush($cPanel)), 0, 0, $W, 34)
  $g.FillRectangle((New-Object System.Drawing.SolidBrush($cBorder)), 0, 34, $W, 1)
  $g.DrawString("● ● ●   apicode  —  ~/project", $fSmall, (New-Object System.Drawing.SolidBrush($cDim)), 14, 9)
  $g.DrawString("v1.20.6  ·  core tools: 9", $fSmall, (New-Object System.Drawing.SolidBrush($cDim)), ($W - 220), 9)

  $y = 50
  $lh = 23
  function Line([string]$s, $c, $font) {
    $script:g.DrawString($s, $font, (New-Object System.Drawing.SolidBrush($c)), 18, $script:y)
    $script:y += $script:lh
  }

  # 第一轮用户输入
  if ($t -lt 1.9) {
    $typed = Typed $promptText $t 0.15 13
    Line ("~/project ❯ " + $typed + $(if ([int]($t * 2) % 2 -eq 0) { "_" } else { " " })) $cText $fBold
  } else {
    Line "~/project ❯ " $cDim $fBold
    Line ("❯ " + $promptText) $cText $fMono
  }

  # read_file
  if ($t -ge 2.0 -and $t -lt 4.2) {
    Line "" $cText $fMono
    Line "● read_file  src/utils.js" $cBlue $fBold
    if ($t -ge 2.5) { Line "  ⎿  Read 42 lines" $cDim $fMono }
    if ($t -ge 2.9) { Line "    12  function parseArgs(argv) {" $cDim $fMono }
    if ($t -ge 3.2) { Line "    13    const opts = { _: [] };" $cDim $fMono }
    if ($t -ge 3.5) { Line "    14    for (let i = 0; i < argv.length; i++) {" $cDim $fMono }
  }
  # edit_file
  if ($t -ge 4.2 -and $t -lt 6.6) {
    Line "" $cText $fMono
    Line "● edit_file  src/utils.js" $cYellow $fBold
    if ($t -ge 4.7) { Line "  ⎿  Updated src/utils.js with 1 addition and 1 removal" $cDim $fMono }
    if ($t -ge 5.0) { Line "    13   - opts[key] = argv[i + 1];" $cRed $fMono }
    if ($t -ge 5.3) { Line "    13   + const [k, v] = arg.slice(2).split('=');" $cLgreen $fMono }
    if ($t -ge 5.6) { Line "    14   + opts[k] = v || argv[++i];" $cLgreen $fMono }
  }
  # run_shell
  if ($t -ge 6.6 -and $t -lt 9.6) {
    Line "" $cText $fMono
    if ($t -lt 8.0) {
      Line ("● run_shell  npm test  " + $spin[[int]($t * 10) % 4]) $cYellow $fBold
    } else {
      Line "● run_shell  npm test" $cYellow $fBold
      Line "  ⎿  ✓ 128 passing" $cGreen $fMono
      Line "     ✓ 0 failing" $cGreen $fMono
    }
  }
  # 助手总结
  if ($t -ge 9.6 -and $t -lt 12.2) {
    Line "" $cText $fMono
    $lines = @(
      @{ s = "已修复 --key=value 解析："; c = $cText },
      @{ s = "  - 同时支持 --key=value 与 --key value"; c = $cDim },
      @{ s = "  - 新增 2 个测试，全部通过"; c = $cDim }
    )
    $k = 0
    foreach ($ln in $lines) {
      if ($t -ge (9.6 + $k * 0.45)) { Line $ln.s $ln.c $fMono }
      $k++
    }
    if ($t -ge 11.0) { Line "  ✓ 改动已保存，/rollback 可回滚" $cGreen $fMono }
  }
  # 第二轮输入 + 提交
  if ($t -ge 12.2) {
    Line "" $cText $fMono
    if ($t -lt 13.9) {
      $typed2 = Typed $secondText $t 12.3 22
      Line ("~/project ❯ " + $typed2 + $(if ([int]($t * 2) % 2 -eq 0) { "_" } else { " " })) $cText $fBold
    } else {
      Line "~/project ❯ " $cDim $fBold
      Line ("❯ " + $secondText) $cText $fMono
      Line "" $cText $fMono
      if ($t -lt 14.5) {
        Line ("● run_shell  git commit  " + $spin[[int]($t * 10) % 4]) $cYellow $fBold
      } else {
        Line "● run_shell  git commit" $cYellow $fBold
        Line "  ⎿  ✓ [main a1b2c3d] fix: parse --key=value" $cGreen $fMono
      }
    }
  }

  # 底部状态栏
  $g.FillRectangle((New-Object System.Drawing.SolidBrush($cBorder)), 0, ($H - 26), $W, 1)
  $g.FillRectangle((New-Object System.Drawing.SolidBrush($cPanel)), 0, ($H - 25), $W, 25)
  $g.DrawString("会话: 12,480 tokens ($0.04)", $fSmall, (New-Object System.Drawing.SolidBrush($cDim)), 14, ($H - 20))
  $g.DrawString("apicode  ·  edit_file  ·  prompt cache", $fSmall, (New-Object System.Drawing.SolidBrush($cDim)), ($W - 330), ($H - 20))

  $g.Dispose()
  $bmp.Save((Join-Path $OutDir ("frame-{0:D4}.png" -f $i)), [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}
Write-Output "rendered $total frames to $OutDir"
