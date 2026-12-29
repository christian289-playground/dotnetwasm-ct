using System.Runtime.InteropServices;

/// <summary>
/// Fills a volume with the fraction of each voxel that lies inside a closed triangle mesh.
/// Vertical lines cross the mesh; each crossing adds the triangle's winding to everything below it,
/// so slice coverage is exact along the line and needs no sorting.
/// </summary>
public static class Voxelizer
{
    private const int Detail = 2;

    private struct Crossing
    {
        public float Height;
        public float Winding;
        public int Next;
    }

    /// <param name="points">Triangle soup, x/height/z per vertex, in millimetres.</param>
    /// <param name="coverage">Receives n × n columns of <paramref name="slices"/> values, 0 to 1.</param>
    public static void Fill(ReadOnlySpan<float> points, int n, int slices, double pixel, double thickness, double bottom, Span<float> coverage)
    {
        coverage.Clear();
        int m = n * Detail;
        var heads = new int[m * m];
        Array.Fill(heads, -1);
        var crossings = new List<Crossing>(points.Length / 3);
        double scale = Detail / pixel, shift = m * .5 - .5, volume = 0;

        Span<double> x = stackalloc double[3], y = stackalloc double[3], h = stackalloc double[3];
        for (int t = 0; t + 9 <= points.Length; t += 9)
        {
            for (int i = 0; i < 3; i++)
            {
                x[i] = points[t + i * 3] * scale + shift;
                h[i] = (points[t + i * 3 + 1] - bottom) / thickness;
                y[i] = points[t + i * 3 + 2] * scale + shift;
            }
            double area = (x[1] - x[0]) * (y[2] - y[0]) - (x[2] - x[0]) * (y[1] - y[0]);
            if (area == 0) continue;
            volume += area * (h[0] + h[1] + h[2]);

            double low = Math.Min(h[0], Math.Min(h[1], h[2])), high = Math.Max(h[0], Math.Max(h[1], h[2]));
            double slopeX = ((h[1] - h[0]) * (y[2] - y[0]) - (h[2] - h[0]) * (y[1] - y[0])) / area;
            double slopeY = ((h[2] - h[0]) * (x[1] - x[0]) - (h[1] - h[0]) * (x[2] - x[0])) / area;
            float winding = Math.Sign(area);
            int first = (int)Math.Ceiling(Math.Max(0, Math.Min(y[0], Math.Min(y[1], y[2]))));
            double last = Math.Min(m, Math.Max(y[0], Math.Max(y[1], y[2])));
            for (int row = first; row < last; row++)
            {
                double left = double.MaxValue, right = double.MinValue;
                for (int i = 0; i < 3; i++)
                {
                    // The lower end always comes first: triangles sharing an edge get the same cut.
                    int a = i, b = (i + 1) % 3;
                    if (y[a] > y[b]) (a, b) = (b, a);
                    if (row < y[a] || row >= y[b]) continue;
                    double cut = x[a] + (row - y[a]) * (x[b] - x[a]) / (y[b] - y[a]);
                    left = Math.Min(left, cut);
                    right = Math.Max(right, cut);
                }
                double end = Math.Min(m, right);
                for (int column = (int)Math.Ceiling(Math.Max(0, left)); column < end; column++)
                {
                    double height = h[0] + (column - x[0]) * slopeX + (row - y[0]) * slopeY;
                    ref int head = ref heads[row * m + column];
                    crossings.Add(new Crossing
                    {
                        Height = (float)Math.Clamp(Math.Clamp(height, low, high), 0, slices), Winding = winding, Next = head
                    });
                    head = crossings.Count - 1;
                }
            }
        }

        float outward = volume < 0 ? -1 : 1;
        var hits = CollectionsMarshal.AsSpan(crossings);
        Span<float> below = stackalloc float[slices + 1], partial = stackalloc float[slices + 1];
        for (int row = 0; row < m; row++)
        for (int column = 0; column < m; column++)
        {
            int hit = heads[row * m + column];
            if (hit < 0) continue;
            below.Clear();
            partial.Clear();
            for (; hit >= 0; hit = hits[hit].Next)
            {
                float height = hits[hit].Height, winding = hits[hit].Winding * outward;
                int slice = (int)height;
                below[slice] += winding;
                partial[slice] += winding * (height - slice);
            }
            var target = coverage.Slice((row / Detail * n + column / Detail) * slices, slices);
            float sum = 0;
            for (int slice = slices - 1; slice >= 0; slice--)
            {
                sum += below[slice + 1];
                target[slice] += Math.Clamp(sum + partial[slice], 0, 1) / (Detail * Detail);
            }
        }
    }
}
