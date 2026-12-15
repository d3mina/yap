using SixLabors.ImageSharp;
using SixLabors.ImageSharp.PixelFormats;
using SixLabors.ImageSharp.Processing;

namespace Yap.Services.Media;

/// <summary>
/// Encodes a compact (~20 to 30 byte) inline image placeholder in the ThumbHash LPQA DCT layout.
/// The server sends this string in message JSON so clients paint a blurred preview at 0 ms.
/// </summary>
public static class ThumbHash
{
    // A 32px max side keeps encode time under 1 ms and preserves all DCT terms (at most 7x7).
    private const int EncodeMaxSide = 32;

    /// <summary>Encodes an already-oriented image to a base64 ThumbHash string.</summary>
    public static string Encode(Image source)
    {
        using var small = source.CloneAs<Rgba32>();
        if (small.Width > EncodeMaxSide || small.Height > EncodeMaxSide)
        {
            small.Mutate(x => x.Resize(new ResizeOptions
            {
                Size = new Size(EncodeMaxSide, EncodeMaxSide),
                Mode = ResizeMode.Max,
                Sampler = KnownResamplers.Box
            }));
        }

        var w = small.Width;
        var h = small.Height;
        var rgba = new byte[w * h * 4];
        small.CopyPixelDataTo(rgba);
        return Convert.ToBase64String(EncodeRgba(w, h, rgba));
    }

    internal static byte[] EncodeRgba(int w, int h, ReadOnlySpan<byte> rgba)
    {
        var count = w * h;
        float avgR = 0, avgG = 0, avgB = 0, avgA = 0;
        for (int i = 0, j = 0; i < count; i++, j += 4)
        {
            var alpha = rgba[j + 3] / 255f;
            avgR += alpha / 255f * rgba[j];
            avgG += alpha / 255f * rgba[j + 1];
            avgB += alpha / 255f * rgba[j + 2];
            avgA += alpha;
        }
        if (avgA > 0)
        {
            avgR /= avgA;
            avgG /= avgA;
            avgB /= avgA;
        }

        var hasAlpha = avgA < count;
        var lLimit = hasAlpha ? 5 : 7;
        var lx = Math.Max(1, (int)Math.Round(lLimit * w / (double)Math.Max(w, h)));
        var ly = Math.Max(1, (int)Math.Round(lLimit * h / (double)Math.Max(w, h)));

        var l = new float[count];
        var p = new float[count];
        var q = new float[count];
        var a = new float[count];

        for (int i = 0, j = 0; i < count; i++, j += 4)
        {
            var alpha = rgba[j + 3] / 255f;
            var r = avgR * (1f - alpha) + alpha / 255f * rgba[j];
            var g = avgG * (1f - alpha) + alpha / 255f * rgba[j + 1];
            var b = avgB * (1f - alpha) + alpha / 255f * rgba[j + 2];
            l[i] = (r + g + b) / 3f;
            p[i] = (r + g) / 2f - b;
            q[i] = r - g;
            a[i] = alpha;
        }

        var (lDc, lAc, lScale) = EncodeChannel(l, w, h, lx, ly);
        var (pDc, pAc, pScale) = EncodeChannel(p, w, h, 3, 3);
        var (qDc, qAc, qScale) = EncodeChannel(q, w, h, 3, 3);
        var (aDc, aAc, aScale) = hasAlpha ? EncodeChannel(a, w, h, 5, 5) : (1f, Array.Empty<float>(), 0f);

        var isLandscape = w > h;
        var lScaleClamped = Math.Clamp(lScale, 0f, 1f);
        var pScaleClamped = Math.Clamp(pScale, 0f, 1.25f);
        var qScaleClamped = Math.Clamp(qScale, 0f, 1.25f);
        var aScaleClamped = Math.Clamp(aScale, 0f, 1f);

        var header24 =
            (uint)Math.Clamp((int)Math.Round(63f * lDc), 0, 63)
            | ((uint)Math.Clamp((int)Math.Round(31.5f + 31.5f * pDc), 0, 63) << 6)
            | ((uint)Math.Clamp((int)Math.Round(31.5f + 31.5f * qDc), 0, 63) << 12)
            | ((uint)Math.Clamp((int)Math.Round(31f * lScaleClamped), 0, 31) << 18)
            | (hasAlpha ? 1u << 23 : 0u);

        var header16 =
            (uint)(isLandscape ? ly : lx)
            | ((uint)Math.Clamp((int)Math.Round(63f * pScaleClamped / 1.25f), 0, 63) << 3)
            | ((uint)Math.Clamp((int)Math.Round(63f * qScaleClamped / 1.25f), 0, 63) << 9)
            | (isLandscape ? 1u << 15 : 0u);

        var acCount = lAc.Length + pAc.Length + qAc.Length + (hasAlpha ? aAc.Length : 0);
        var headerBytes = hasAlpha ? 6 : 5;
        var hash = new byte[headerBytes + (acCount + 1) / 2];

        hash[0] = (byte)(header24 & 0xff);
        hash[1] = (byte)((header24 >> 8) & 0xff);
        hash[2] = (byte)((header24 >> 16) & 0xff);
        hash[3] = (byte)(header16 & 0xff);
        hash[4] = (byte)((header16 >> 8) & 0xff);
        if (hasAlpha)
        {
            hash[5] = (byte)(
                Math.Clamp((int)Math.Round(15f * aDc), 0, 15)
                | (Math.Clamp((int)Math.Round(15f * aScaleClamped), 0, 15) << 4));
        }

        var acIndex = 0;
        var acStart = headerBytes;
        void WriteAc(float[] coeffs, float scale)
        {
            foreach (var c in coeffs)
            {
                var norm = scale > 0f ? Math.Clamp(c / scale, -1f, 1f) : 0f;
                var nibble = (byte)Math.Clamp((int)Math.Round(7.5f + 7.5f * norm), 0, 15);
                hash[acStart + (acIndex >> 1)] |= (byte)(nibble << ((acIndex & 1) * 4));
                acIndex++;
            }
        }

        WriteAc(lAc, lScaleClamped);
        WriteAc(pAc, pScaleClamped);
        WriteAc(qAc, qScaleClamped);
        if (hasAlpha) WriteAc(aAc, aScaleClamped);

        return hash;
    }

    private static (float Dc, float[] Ac, float Scale) EncodeChannel(float[] channel, int w, int h, int nx, int ny)
    {
        float dc = 0, scale = 0;
        var ac = new List<float>(nx * ny);
        var fx = new float[w];
        var invCount = 1f / (w * h);

        for (var cy = 0; cy < ny; cy++)
        {
            for (var cx = 0; cx * ny < nx * (ny - cy); cx++)
            {
                for (var x = 0; x < w; x++)
                    fx[x] = MathF.Cos(MathF.PI / w * cx * (x + 0.5f));

                float sum = 0;
                for (var y = 0; y < h; y++)
                {
                    var fy = MathF.Cos(MathF.PI / h * cy * (y + 0.5f));
                    var row = y * w;
                    for (var x = 0; x < w; x++)
                        sum += channel[row + x] * fx[x] * fy;
                }

                // Orthonormal 2D DCT-II scaling: non-zero frequency axes have basis norm squared 1/2 each, so
                // multiplying here lets the JS decoder sum ac[j] * cos_x * cos_y with no extra scaling factors.
                var coeff = sum * invCount * (cx > 0 ? 2f : 1f) * (cy > 0 ? 2f : 1f);
                if (cx > 0 || cy > 0)
                {
                    ac.Add(coeff);
                    scale = MathF.Max(scale, MathF.Abs(coeff));
                }
                else
                {
                    dc = coeff;
                }
            }
        }

        return (dc, ac.ToArray(), scale);
    }
}
