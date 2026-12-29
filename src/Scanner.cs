using System.Runtime.InteropServices;
using System.Runtime.InteropServices.JavaScript;
using System.Runtime.Intrinsics;

/// <summary>
/// Parallel-beam CT. Volumes are n × n columns of <c>slices</c> values, height running fastest,
/// so every slice of a column is projected and reconstructed together with SIMD.
/// Attenuation is per centimetre; geometry is in millimetres.
/// </summary>
public static unsafe partial class Scanner
{
    private const int Lanes = 4;

    private static int n, slices, views, measured, rebuilt;
    private static double pixel, thickness, bottom, step, photons, gain;
    private static bool filtered;
    private static Random noise = new(1);
    private static float[] taps = [];

    // Pinned buffers: the page reads them in place through the WebAssembly heap.
    private static float[] mesh = [], solid = [], filled = [], truth = [], recon = [], coverage = [], defect = [], sinogram = [], row = [], slice = [];
    private static byte[] display = [];

    private static float[] Pinned(int length) => GC.AllocateArray<float>(length, pinned: true);
    private static int Address(float[] buffer) => (int)Marshal.UnsafeAddrOfPinnedArrayElement(buffer, 0);

    [JSExport]
    public static void Setup(int size, int sliceCount, double pixelSize, double sliceThickness, double bottomHeight)
    {
        if (size < 16 || sliceCount < Lanes || sliceCount % Lanes != 0) throw new ArgumentException("단면 크기가 올바르지 않습니다.");
        if (!(pixelSize > 0 && sliceThickness > 0)) throw new ArgumentException("복셀 크기는 0보다 커야 합니다.");
        if (n != size || slices != sliceCount)
        {
            int length = size * size * sliceCount;
            solid = Pinned(length);
            filled = Pinned(length);
            truth = Pinned(length);
            recon = Pinned(length);
            coverage = Pinned(length);
            defect = Pinned(length);
            row = Pinned(size * sliceCount);
            slice = Pinned(size * size * 2);
            display = GC.AllocateArray<byte>(length, pinned: true);
        }
        (n, slices, pixel, thickness, bottom) = (size, sliceCount, pixelSize, sliceThickness, bottomHeight);
        views = measured = rebuilt = 0;
        Array.Clear(solid);
        Array.Clear(filled);
        ResetDefects();
    }

    /// <summary>Address the page writes a triangle soup to before AddSolid or AddDefect.</summary>
    [JSExport]
    public static int MeshBuffer(int floats)
    {
        if (mesh.Length < floats) mesh = Pinned(floats);
        return Address(mesh);
    }

    /// <returns>Volume of the part inside the scan window, in mm³.</returns>
    [JSExport]
    public static double AddSolid(int floats, double attenuation)
    {
        Voxelizer.Fill(mesh.AsSpan(0, floats), n, slices, pixel, thickness, bottom, coverage);
        double sum = 0;
        for (int i = 0; i < solid.Length; i++)
        {
            float inside = coverage[i];
            if (inside == 0) continue;
            sum += inside;
            solid[i] += ((float)attenuation - solid[i]) * inside;
            filled[i] += (1 - filled[i]) * inside;
        }
        ResetDefects();
        return sum * pixel * pixel * thickness;
    }

    [JSExport]
    public static void ResetDefects()
    {
        solid.CopyTo(truth, 0);
        Array.Clear(defect);
    }

    /// <summary>Replaces material inside the mesh; air around the part stays air.</summary>
    /// <returns>Volume of material replaced, in mm³.</returns>
    [JSExport]
    public static double AddDefect(int floats, double attenuation)
    {
        Voxelizer.Fill(mesh.AsSpan(0, floats), n, slices, pixel, thickness, bottom, coverage);
        double sum = 0;
        for (int i = 0; i < truth.Length; i++)
        {
            float inside = coverage[i];
            if (inside == 0 || filled[i] == 0) continue;
            sum += inside * filled[i];
            truth[i] += ((float)attenuation * filled[i] - truth[i]) * inside;
            defect[i] = Math.Max(defect[i], inside);
        }
        return sum * pixel * pixel * thickness;
    }

    /// <summary>Highest attenuation in the part; sets the grey scale and the PSNR peak.</summary>
    [JSExport]
    public static double Peak()
    {
        float peak = 0;
        foreach (float value in truth) peak = Math.Max(peak, value);
        return peak;
    }

    /// <param name="count">Photons per detector pixel without a part; 0 measures without noise.</param>
    [JSExport]
    public static void StartScan(int viewCount, double rangeDegrees, double count, string filter)
    {
        if (viewCount is < 1 or > 720 || !(rangeDegrees is > 0 and <= 180)) throw new ArgumentException("촬영 각도 설정이 올바르지 않습니다.");
        int length = viewCount * n * slices;
        if (sinogram.Length != length) sinogram = Pinned(length);
        (views, step, photons, measured) = (viewCount, rangeDegrees * Math.PI / 180 / viewCount, count, 0);
        noise = new Random(20260729);
        StartReconstruction(filter);
    }

    /// <summary>Restarts back-projection from the stored measurements.</summary>
    [JSExport]
    public static void StartReconstruction(string filter)
    {
        filtered = filter != "none";
        taps = Taps(filter, n);
        gain = 1;
        rebuilt = 0;
        Array.Clear(recon);
    }

    /// <summary>Measures the next view if needed, then adds it to the volume.</summary>
    /// <returns>Views reconstructed so far.</returns>
    [JSExport]
    public static int Step()
    {
        if (rebuilt >= views) return rebuilt;
        double angle = rebuilt * step;
        fixed (float* line = &sinogram[rebuilt * n * slices])
        {
            if (rebuilt == measured)
            {
                Project(line, angle);
                measured++;
            }
            if (filtered) Filter(line);
            else new ReadOnlySpan<float>(line, n * slices).CopyTo(row);
        }
        BackProject(angle);
        rebuilt++;
        gain = 1;
        if (!filtered) MatchMass();
        return rebuilt;
    }

    /// <summary>Joseph's method: one sample per grid line along the ray's steeper axis.</summary>
    private static void Project(float* line, double angle)
    {
        double cos = Math.Cos(angle), sin = Math.Sin(angle), centre = (n - 1) * .5;
        bool alongX = Math.Abs(cos) >= Math.Abs(sin);
        double major = alongX ? cos : sin, minor = alongX ? sin : cos;
        double slope = minor / major;
        var length = Vector128.Create((float)(pixel * .1 / Math.Abs(major)));
        int strideMajor = (alongX ? 1 : n) * slices, strideMinor = (alongX ? n : 1) * slices;
        new Span<float>(line, n * slices).Clear();
        fixed (float* volume = truth)
        for (int u = 0; u < n; u++)
        {
            // Detector axis (-sin, cos), ray direction (cos, sin).
            double offset = (u - centre) / major * (alongX ? 1 : -1);
            float* target = line + u * slices;
            for (int i = 0; i < n; i++)
            {
                double at = centre + offset + (i - centre) * slope;
                int cell = (int)Math.Floor(at);
                if (cell < 0 || cell >= n - 1) continue;
                float* a = volume + i * strideMajor + cell * strideMinor, b = a + strideMinor;
                var right = Vector128.Create((float)(at - cell));
                var left = Vector128<float>.One - right;
                for (int k = 0; k < slices; k += Lanes)
                    (Vector128.Load(target + k) + Vector128.Load(a + k) * left + Vector128.Load(b + k) * right).Store(target + k);
            }
            for (int k = 0; k < slices; k += Lanes) (Vector128.Load(target + k) * length).Store(target + k);
        }
        if (photons > 0) AddNoise(line);
    }

    /// <summary>Photon counting noise, normal approximation of Poisson; a pixel never counts below one photon.</summary>
    private static void AddNoise(float* line)
    {
        for (int i = 0; i < n * slices; i++)
        {
            double expected = photons * Math.Exp(-line[i]);
            double normal = Math.Sqrt(-2 * Math.Log(1 - noise.NextDouble())) * Math.Cos(2 * Math.PI * noise.NextDouble());
            line[i] = (float)-Math.Log(Math.Max(1, expected + Math.Sqrt(expected) * normal) / photons);
        }
    }

    /// <summary>Sampled ramp filters, without the 1 / pixel factor applied in Filter.</summary>
    private static float[] Taps(string filter, int count)
    {
        static double Ramp(int i) => i == 0 ? .25 : i % 2 == 0 ? 0 : -1 / (Math.PI * Math.PI * i * i);
        Func<int, double> tap = filter switch
        {
            "ramp" => Ramp,
            "shepp" => i => -2 / (Math.PI * Math.PI * (4.0 * i * i - 1)),
            "hann" => i => .5 * Ramp(i) + .25 * (Ramp(Math.Abs(i - 1)) + Ramp(i + 1)),
            "none" => _ => 0,
            _ => throw new ArgumentException("지원하지 않는 필터입니다.")
        };
        return [.. Enumerable.Range(0, count).Select(i => (float)tap(i))];
    }

    private static void Filter(float* line)
    {
        float scale = (float)(10 / pixel);
        fixed (float* output = row)
        for (int u = 0; u < n; u++)
        {
            float* target = output + u * slices;
            new Span<float>(target, slices).Clear();
            for (int v = 0; v < n; v++)
            {
                float tap = taps[Math.Abs(u - v)];
                if (tap == 0) continue;
                float* source = line + v * slices;
                var weight = Vector128.Create(tap * scale);
                for (int k = 0; k < slices; k += Lanes)
                    (Vector128.Load(target + k) + Vector128.Load(source + k) * weight).Store(target + k);
            }
        }
    }

    private static void BackProject(double angle)
    {
        double cos = Math.Cos(angle), sin = Math.Sin(angle), centre = (n - 1) * .5, radius = centre * centre;
        fixed (float* volume = recon, line = row)
        for (int y = 0; y < n; y++)
        for (int x = 0; x < n; x++)
        {
            double dx = x - centre, dy = y - centre;
            if (dx * dx + dy * dy > radius) continue;
            double at = centre - dx * sin + dy * cos;
            int cell = Math.Clamp((int)at, 0, n - 2);
            float* target = volume + (y * n + x) * slices, a = line + cell * slices, b = a + slices;
            var right = Vector128.Create((float)((at - cell) * step));
            var left = Vector128.Create((float)((1 - (at - cell)) * step));
            for (int k = 0; k < slices; k += Lanes)
                (Vector128.Load(target + k) + Vector128.Load(a + k) * left + Vector128.Load(b + k) * right).Store(target + k);
        }
    }

    /// <summary>Unfiltered back-projection has no absolute scale, so its total is matched to the measured mass.</summary>
    private static void MatchMass()
    {
        double mass = Sum(sinogram.AsSpan(0, rebuilt * n * slices)) / rebuilt * pixel * .1;
        double total = Sum(recon) * pixel * pixel * .01;
        gain = total > 0 ? mass / total : 1;
    }

    private static double Sum(ReadOnlySpan<float> values)
    {
        var sums = Vector128<float>.Zero;
        double total = 0;
        for (int i = 0; i < values.Length; i += Lanes)
        {
            sums += Vector128.Create(values.Slice(i, Lanes));
            if ((i & 4095) != 4092) continue;
            total += Vector128.Sum(sums);
            sums = Vector128<float>.Zero;
        }
        return total + Vector128.Sum(sums);
    }

    /// <summary>Copies one slice of the part and the reconstruction to SliceBuffer.</summary>
    /// <returns>Root-mean-square error inside the field of view, per centimetre.</returns>
    [JSExport]
    public static double Slice(int index)
    {
        if ((uint)index >= (uint)slices) throw new ArgumentOutOfRangeException(nameof(index));
        double centre = (n - 1) * .5, radius = centre * centre, sum = 0;
        int count = 0, pixels = n * n;
        for (int y = 0, i = 0; y < n; y++)
        for (int x = 0; x < n; x++, i++)
        {
            float original = truth[i * slices + index], restored = recon[i * slices + index] * (float)gain;
            slice[i] = original;
            slice[pixels + i] = restored;
            if ((x - centre) * (x - centre) + (y - centre) * (y - centre) > radius) continue;
            sum += (restored - original) * (restored - original);
            count++;
        }
        return Math.Sqrt(sum / count);
    }

    /// <returns>Volume RMSE per centimetre, PSNR in dB, and the share of defect contrast recovered (NaN without a defect).</returns>
    [JSExport]
    public static double[] Quality()
    {
        double centre = (n - 1) * .5, radius = centre * centre, error = 0, expected = 0, found = 0;
        long count = 0;
        for (int y = 0; y < n; y++)
        for (int x = 0; x < n; x++)
        {
            if ((x - centre) * (x - centre) + (y - centre) * (y - centre) > radius) continue;
            int start = (y * n + x) * slices;
            for (int i = start; i < start + slices; i++)
            {
                double restored = recon[i] * gain, original = truth[i], difference = restored - original;
                error += difference * difference;
                if (defect[i] == 0) continue;
                // Signed by the real change, so voids and dense inclusions both count as contrast.
                double change = original - solid[i];
                expected += change * change;
                found += (restored - solid[i]) * change;
            }
            count += slices;
        }
        double rmse = Math.Sqrt(error / count);
        return [rmse, 20 * Math.Log10(Peak() / rmse), expected > 0 ? found / expected : double.NaN];
    }

    /// <summary>Reconstruction as bytes, 0 to the peak, for the 3D texture.</summary>
    [JSExport]
    public static int VolumeBuffer(double peak)
    {
        float scale = (float)(255 * gain / peak);
        for (int i = 0; i < recon.Length; i++) display[i] = (byte)Math.Clamp(recon[i] * scale, 0, 255);
        return (int)Marshal.UnsafeAddrOfPinnedArrayElement(display, 0);
    }

    [JSExport]
    public static int SliceBuffer() => Address(slice);

    [JSExport]
    public static int SinogramBuffer() => Address(sinogram);
}
