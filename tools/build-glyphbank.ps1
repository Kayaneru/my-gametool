# my-plugin-latale-ocr glyph bank generator (Windows only, run once)
#
#   powershell -ExecutionPolicy Bypass -File plugins\my-plugin-latale-ocr\tools\build-glyphbank.ps1
#
# The game UI renders text with Windows' built-in MingLiU bitmap strikes at 12px
# (GDI, single-bit, no antialiasing). This script renders the same charset with
# the same GDI settings and packs the glyph bitmaps into a compact bank file.
#
# Output: plugins/my-plugin-latale-ocr/resources/fontbank/mingliu-12px.bin
#         plugins/my-plugin-latale-ocr/resources/fontbank/mingliu-12px-bold.bin
# Only bitmaps are stored; the font itself stays under Microsoft's license.
#
# NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads .ps1 as ANSI
# unless it has a BOM, and non-ASCII text would corrupt the format strings.

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$pluginRoot = Split-Path -Parent $here
$outDir = Join-Path $pluginRoot 'resources\fontbank'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$source = @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.IO;
using System.Text;

public class GlyphBankBuilder
{
    const int CELL = 24;
    const int COLS = 20;
    const int ROWS = 20;

    public static int Build(int[] codes, string outPath, string fontName, float pt, int px, bool bold)
    {
        using (var font = new Font(fontName, pt, bold ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Point))
        using (var bmp = new Bitmap(CELL * COLS, CELL * ROWS, PixelFormat.Format24bppRgb))
        using (var g = Graphics.FromImage(bmp))
        {
            g.TextRenderingHint = TextRenderingHint.SingleBitPerPixelGridFit;
            g.Clear(Color.White);

            var records = new List<byte[]>();
            int batch = COLS * ROWS;

            for (int start = 0; start < codes.Length; start += batch)
            {
                g.Clear(Color.White);
                int n = Math.Min(batch, codes.Length - start);

                for (int i = 0; i < n; i++)
                {
                    int ch = codes[start + i];
                    if (ch < 32) continue;
                    int cx = (i % COLS) * CELL;
                    int cy = (i / COLS) * CELL;
                    g.DrawString(((char)ch).ToString(), font, Brushes.Black, cx, cy);
                }

                var data = bmp.LockBits(new Rectangle(0, 0, bmp.Width, bmp.Height),
                    ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
                int stride = data.Stride;
                byte[] buf = new byte[stride * bmp.Height];
                System.Runtime.InteropServices.Marshal.Copy(data.Scan0, buf, 0, buf.Length);
                bmp.UnlockBits(data);

                for (int i = 0; i < n; i++)
                {
                    int ch = codes[start + i];
                    if (ch < 32) continue;
                    int cx = (i % COLS) * CELL;
                    int cy = (i / COLS) * CELL;

                    int x0 = int.MaxValue, y0 = int.MaxValue, x1 = -1, y1 = -1;
                    for (int y = 0; y < CELL; y++)
                    {
                        for (int x = 0; x < CELL; x++)
                        {
                            int b = buf[(cy + y) * stride + (cx + x) * 3];
                            if (b < 128)
                            {
                                if (x < x0) x0 = x;
                                if (x > x1) x1 = x;
                                if (y < y0) y0 = y;
                                if (y > y1) y1 = y;
                            }
                        }
                    }
                    if (x1 < 0) continue; // no glyph

                    int w = x1 - x0 + 1;
                    int h = y1 - y0 + 1;
                    if (w > 16 || h > 16) continue;

                    byte[] rows = new byte[h * 2];
                    for (int y = 0; y < h; y++)
                    {
                        int bits = 0;
                        for (int x = 0; x < w; x++)
                        {
                            int b = buf[(cy + y0 + y) * stride + (cx + x0 + x) * 3];
                            if (b < 128) bits |= 1 << (15 - x);
                        }
                        rows[y * 2] = (byte)(bits & 0xFF);
                        rows[y * 2 + 1] = (byte)((bits >> 8) & 0xFF);
                    }

                    byte[] rec = new byte[6 + rows.Length];
                    rec[0] = (byte)(ch & 0xFF);
                    rec[1] = (byte)((ch >> 8) & 0xFF);
                    rec[2] = (byte)((ch >> 16) & 0xFF);
                    rec[3] = (byte)((ch >> 24) & 0xFF);
                    rec[4] = (byte)w;
                    rec[5] = (byte)h;
                    Array.Copy(rows, 0, rec, 6, rows.Length);
                    records.Add(rec);
                }
            }

            using (var fs = File.Create(outPath))
            using (var bw = new BinaryWriter(fs))
            {
                bw.Write(Encoding.ASCII.GetBytes("GBK1"));
                bw.Write((byte)1);      // format version
                bw.Write((byte)px);     // rendered pixel size
                bw.Write((int)records.Count);
                for (int i = 0; i < records.Count; i++) bw.Write(records[i]);
            }
            return records.Count;
        }
    }
}
'@

Add-Type -TypeDefinition $source -ReferencedAssemblies System.Drawing

$codes = New-Object System.Collections.Generic.List[int]
for ($c = 0x20; $c -le 0x7E; $c++) { $codes.Add($c) }
for ($c = 0xA0; $c -le 0xFF; $c++) { $codes.Add($c) }
for ($c = 0x2000; $c -le 0x206F; $c++) { $codes.Add($c) }
for ($c = 0x3000; $c -le 0x303F; $c++) { $codes.Add($c) }
for ($c = 0x4E00; $c -le 0x9FFF; $c++) { $codes.Add($c) }
for ($c = 0xFF00; $c -le 0xFFEF; $c++) { $codes.Add($c) }
foreach ($c in @(0x203B, 0x2605, 0x2606, 0x25C6, 0x25C7, 0x25A0, 0x25A1, 0x25CF, 0x25CB, 0x25B2, 0x25B3, 0x2192, 0x2190, 0x2191, 0x2193, 0x2261, 0x3007)) {
  if (-not $codes.Contains($c)) { $codes.Add($c) }
}

Write-Host ("chars: {0}" -f $codes.Count)
$chars = $codes.ToArray()

$variants = @(
  @{ file = 'mingliu-12px.bin'; bold = $false },
  @{ file = 'mingliu-12px-bold.bin'; bold = $true }
)

foreach ($v in $variants) {
  $outFile = Join-Path $outDir $v.file
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $count = [GlyphBankBuilder]::Build($chars, $outFile, 'MingLiU', 9, 12, $v.bold)
  $sw.Stop()
  $size = (Get-Item $outFile).Length
  $msg = "{0}: {1} glyphs, {2} bytes, {3:N1}s" -f $v.file, $count, $size, $sw.Elapsed.TotalSeconds
  Write-Host $msg
}

Write-Host ("output dir: " + $outDir)
