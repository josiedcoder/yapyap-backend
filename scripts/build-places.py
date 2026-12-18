# Run: python3 scripts/build-places.py <folder with cities1000.txt and admin1CodesASCII.txt from download.geonames.org/export/dump> geo/places.tsv.gz
# Data: GeoNames (geonames.org), CC BY 4.0.
# Turns GeoNames cities1000 + admin1 names into a small TSV: id, name, ascii, country, region, lat, lon, population.
import sys, gzip, re
src, out = sys.argv[1], sys.argv[2]
regions = {}
for line in open(src + '/admin1CodesASCII.txt', encoding='utf-8'):
    code, name, ascii_, _ = line.rstrip('\n').split('\t')
    regions[code] = re.sub(r'\s+(State|Province|Region|Governorate|Prefecture|County|Oblast)$', '', name)
rows = 0
with gzip.open(out, 'wt', encoding='utf-8', compresslevel=9) as f:
    for line in open(src + '/cities1000.txt', encoding='utf-8'):
        c = line.rstrip('\n').split('\t')
        if len(c) < 15 or c[6] != 'P':
            continue
        name = c[1].replace('\t', ' ').strip()
        if not name:
            continue
        region = regions.get(f'{c[8]}.{c[10]}', '')
        f.write('\t'.join([c[0], name, c[2].strip(), c[8], region, f'{float(c[4]):.4f}', f'{float(c[5]):.4f}', c[14] or '0']) + '\n')
        rows += 1
print('rows', rows)
