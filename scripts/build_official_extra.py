# 從學校正式財產資料（3140101 一般用途電腦系統）挑出「系統清冊（inventory_items）沒有」的電腦，
# 輸出 data/official-computers.json，讓報廢點收拍到這些財產標籤時，能用正式資料加入報廢清單。
# 不輸出保管人姓名。用法：py -I scripts/build_official_extra.py <清冊財產編號清單檔(逗號分隔)>
import openpyxl, sys, json, re
sys.stdout.reconfigure(encoding='utf-8')
SRC = r'D:/00資訊組2020/0524財產資料_凱揚/3140101一般用途電腦系統.xlsx'
inv = set(open(sys.argv[1], encoding='utf-8').read().strip().split(','))
ws = openpyxl.load_workbook(SRC, read_only=True, data_only=True).worksheets[0]
rows = [r for r in list(ws.iter_rows(values_only=True))[1:] if r and r[2]]
clean = lambda v: re.sub(r'\s+', ' ', str(v if v is not None else '')).strip()
out = []
for r in rows:
    pn = clean(r[2])
    if not pn or pn in inv:
        continue
    out.append({
        'pn': pn,                     # 財產序號
        'cat': clean(r[1]),           # 財產編號（分類）
        'name': clean(r[3]),          # 財產名稱
        'spec': clean(r[4]),          # 特徵及說明
        'date': clean(r[27]) or clean(r[5]),  # 取得日期（民國）
        'price': r[30] if isinstance(r[30], (int, float)) else clean(r[30]),
        'loc': clean(r[16]),          # 存放地點一
        'unit': clean(r[13]),         # 保管單位
        'old': clean(r[23]),          # 舊財產編號（舊標籤上的 3000xxx）
    })
out.sort(key=lambda x: x['pn'])
json.dump({'source': '0524財產資料 3140101一般用途電腦系統（系統清冊沒有的部分）', 'count': len(out), 'items': out},
          open('data/official-computers.json', 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
print(len(out), 'items')
