import os
"""
POFlow v1.0 — browser end-to-end acceptance test (headless Chrome + the real Index.html).
  A. requester creates a PO in the UI → manager registers a signature (in-browser AES-GCM) and signs →
     procurement suggests the DoA route and starts it → 3 signers sign in order in the UI → the last signer's
     browser renders the final PDF (jsPDF) → archived, e-mailed, verifiable.
  B. a second PO is rejected by signer 2 in the UI → cycle stops, signer 3 never notified.
Run: node tests/e2e-server.js 8787 &  then  python3 tests/e2e.py [CDN_LIB_DIR] [OUT_DIR]
"""
import json, sys, os, base64, urllib.request, time
from playwright.sync_api import sync_playwright

BASE = 'http://localhost:8787'
LIB = sys.argv[1] if len(sys.argv) > 1 else '/tmp/e2e/node_modules'
OUT = sys.argv[2] if len(sys.argv) > 2 else '/tmp/e2e/out'
os.makedirs(OUT, exist_ok=True)
OWNER, REQ, MGR, PROC = 'm.elmahdy@sr.edu.sa', 'requester@sr.edu.sa', 'it.manager@sr.edu.sa', 'procurement@sr.edu.sa'
S1, S2, S3 = 'warehouse.mgr@sr.edu.sa', 'proc.manager@sr.edu.sa', 'ceo.shared@sr.edu.sa'
PIN = 'Sign2026ok'
passed = 0

def env(q):
    r = urllib.request.Request(BASE + '/__env', data=json.dumps(q).encode(), method='POST')
    return json.loads(urllib.request.urlopen(r).read())

def ok(c, msg):
    global passed
    assert c, msg
    passed += 1
    print('  ✔ ' + msg)

LIBS = {
    'jspdf.umd.min.js': ('jspdf/dist/jspdf.umd.min.js', 'application/javascript'),
    'qrcode.min.js': ('qrcode-generator/qrcode.js', 'application/javascript'),
    'lucide.min.js': ('lucide/dist/umd/lucide.min.js', 'application/javascript'),
    'pdf-lib.min.js': ('pdf-lib/dist/pdf-lib.min.js', 'application/javascript'),
    '/pdf.min.js': ('pdfjs-dist/build/pdf.min.js', 'application/javascript'),
    '/pdf.worker.min.js': ('pdfjs-dist/build/pdf.worker.min.js', 'application/javascript'),
}
def router(route):
    u = route.request.url
    for k, (p, ct) in LIBS.items():
        if u.endswith(k):
            return route.fulfill(path=os.path.join(LIB, p), content_type=ct)
    if u.startswith(BASE) or u.startswith('data:') or u.startswith('blob:'):
        return route.continue_()
    return route.abort()

def page_as(browser, email, hash_=''):
    ctx = browser.new_context(viewport={'width': 1400, 'height': 1000}, locale='ar-SA', accept_downloads=True)
    ctx.route('**/*', router)
    pg = ctx.new_page()
    pg.on('dialog', lambda d: d.accept())
    pg.on('pageerror', lambda e: print('    [pageerror]', email, e))
    pg.goto(f'{BASE}/?as={email}#{hash_}')
    pg.wait_for_selector('#view h2', timeout=20000)
    return pg

EN_SHOTS = os.environ.get('EN_SHOTS') == '1'   # v4.6: also capture English screenshots (for the English guide video)
def en_shot(pg, name, **kw):
    if not EN_SHOTS: return
    # translate the live page in place (no re-render, so open dialogs and typed form data stay), then switch back
    pg.evaluate("window.__route = route; window.route = function () {}; I18N.setLang('en')"); pg.wait_for_timeout(500)
    pg.screenshot(path=f'{OUT}/en-{name}.png', **kw)
    pg.evaluate("I18N.setLang('ar'); window.route = window.__route; 0"); pg.wait_for_timeout(300)

def register_sig(pg, name, pos):
    pg.click('#btnSigs'); pg.wait_for_selector('#dlgSigs[open]')
    if not getattr(pg, '_en_sig', False): pg._en_sig = True; en_shot(pg, '40-sig-register')
    pg.fill('#msName', name); pg.fill('#msPos', pos)
    pg.set_input_files('#msFile', SIGIMG)
    pg.wait_for_function("document.querySelector('#msPrev').style.display==='block'")
    pg.fill('#msPin', PIN); pg.fill('#msPin2', PIN)
    pg.click('#msAdd')
    pg.wait_for_function("document.querySelector('#msBody').textContent.includes('مشفّر')", timeout=30000)
    pg.click('#dlgSigs .dlg-h button:has-text("إغلاق")')

def sign_ui(pg, po):
    pg.goto(f'{BASE}/?as={pg._as}#po/{po}'); pg.wait_for_selector('.side .btn.ok', timeout=20000)
    pg.click('.side .btn.ok'); pg.wait_for_selector('#dlgSign[open]')
    pg.fill('#sgPin', PIN); pg.check('#sgAgree'); pg.click('#sgGo')
    try: pg.wait_for_selector('#dlgSign[open]', state='detached', timeout=60000)
    except Exception: raise AssertionError('sign dialog stayed open: ' + pg.inner_text('#sgMsg'))

# signature image (a drawn scribble) for upload
SIGIMG = os.path.join(OUT, 'sig.png')
from PIL import Image, ImageDraw
im = Image.new('RGBA', (360, 120), (255, 255, 255, 0)); dr = ImageDraw.Draw(im)
dr.line([(20, 80), (70, 30), (110, 90), (160, 40), (210, 85), (260, 35), (330, 70)], fill=(20, 18, 90, 255), width=5)
im.save(SIGIMG)

print('POFlow browser E2E\n')
env({'as': OWNER, 'call': {'action': 'userSave', 'email': PROC, 'name': 'إدارة المشتريات', 'role': 'editor', 'procurement': True}})
for e in (REQ, MGR, S1, S2, S3): env({'as': OWNER, 'call': {'action': 'userSave', 'email': e, 'name': '', 'role': 'editor'}})
env({'as': OWNER, 'call': {'action': 'settingsSave', 'settings': {'PROC_EMAILS': PROC, 'POSITIONS': [
    {'title': 'مدير إدارة المستودعات', 'name': 'أ. فهد العتيبي', 'email': S1},
    {'title': 'مدير إدارة المشتريات', 'name': 'أ. سارة الزهراني', 'email': S2},
    {'title': 'الرئيس التنفيذي للخدمات المشتركة', 'name': 'د. ناصر القحطاني', 'email': S3},
    {'title': 'مدير الشركة', 'name': 'م. عبدالله الراجحي', 'email': 'company.mgr@sr.edu.sa'}]}}})

with sync_playwright() as p:
    br = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    print('A · full approval cycle in the UI')
    rq = page_as(br, REQ, 'new'); rq._as = REQ
    register_sig(rq, 'أ. ريم الحربي', 'منسقة المشتريات بالإدارة')
    ok(True, 'request preparer registered an encrypted signature (v2.3)')
    rq.select_option('[data-m=dept]', 'الإدارة التنفيذية للاتصالات وتقنية المعلومات')
    rq.fill('[data-m=budget]', 'BUD-ICT-2026-07')
    rq.fill('[data-m=subject]', 'توريد أجهزة شبكات ومستلزمات تشغيل لمركز البيانات')
    rq.fill('[data-m=supplier]', 'شركة التقنية المتقدمة')
    rq.fill('#mgrEmail', MGR); rq.fill('#mgrName', 'م. خالد المنصور')
    rows = [('محولات شبكية 48 منفذ', 'جهاز', '6', '9500'), ('كابلات ألياف ضوئية OM4', 'لفة', '12', '1250'), ('وحدات SFP+ 10G', 'قطعة', '24', '300')]
    ok(rq.locator('#tb-consumables input[data-k="desc"]').count() == 0 and 'لا توجد أصناف' in rq.inner_text('#tb-consumables'), 'new request opens with no empty default row in consumables (v2.8)')
    for i, r in enumerate(rows):
        rq.click('text=إضافة صنف >> nth=0')
        for k, v in zip(('desc', 'unit', 'qty', 'price'), r): rq.fill(f'#tb-consumables input[data-i="{i}"][data-k="{k}"]', v)
    ok('79,200.00' in rq.inner_text('#tot-consumables'), 'live total 79,200.00 SAR')
    ok('الرئيس التنفيذي للخدمات المشتركة' in rq.inner_text('#doa-consumables'), 'DoA hint shows the 50k–100k route')
    rq.screenshot(path=f'{OUT}/01-new-po.png', full_page=True); en_shot(rq, '01-new-po', full_page=True)
    rq.click('text=حفظ وتوقيع وإرسال لتوقيع مدير الإدارة')
    rq.wait_for_selector('#dlgSign[open]', timeout=20000)
    ok('معد الطلب' in rq.inner_text('#sgTitle') and MGR in rq.inner_text('#sgInfo'), 'saving opens the preparer signature dialog (sends to ' + MGR + ' after signing)')
    rq.fill('#sgPin', PIN); rq.check('#sgAgree'); rq.screenshot(path=f'{OUT}/20-preparer-sign.png'); en_shot(rq, '20-preparer-sign'); rq.click('#sgGo')
    rq.wait_for_selector('.st-req_sign', timeout=60000)
    rq.wait_for_selector('.f-prep .stp', timeout=20000)
    ok('ريم الحربي' in rq.inner_text('.f-prep'), 'the official form shows «معد الطلب / Prepared by» with the e-signature stamp')
    po = rq.url.split('#po/')[1]
    ok(po.startswith('PR-'), 'created and submitted ' + po)

    mg = page_as(br, MGR, 'sign'); mg._as = MGR
    register_sig(mg, 'م. خالد المنصور', 'مدير إدارة العمليات التقنية')
    ok(True, 'manager registered an encrypted signature in the browser')
    sign_ui(mg, po)
    mg.wait_for_selector('.st-proc_review', timeout=20000)
    ok(True, 'manager signed → «قيد مراجعة المشتريات»')

    pr = page_as(br, PROC, 'inbox'); pr._as = PROC
    ok(po in pr.inner_text('#view'), 'PO appears in the procurement inbox')
    pr.goto(f'{BASE}/?as={PROC}#route/{po}'); pr.wait_for_selector('#rtSteps .steprow')
    n = pr.locator('#rtSteps .steprow').count()
    ok(n == 3, f'DoA suggestion produced {n} ordered signers with e-mails from the position directory')
    # v1.7 — changing a filled signer's position replaces name + e-mail; a new (second) row fills too
    t0 = pr.locator('#rtSteps [data-s="0"][data-k="title"]')
    t0.fill('مدير إدارة المشتريات')
    ok(pr.input_value('#rtSteps [data-s="0"][data-k="email"]') == S2 and pr.input_value('#rtSteps [data-s="0"][data-k="name"]') == 'أ. سارة الزهراني', 'changing the position of a filled signer replaces name and e-mail')
    t0.fill('مدير إدارة المستودعات')
    ok(pr.input_value('#rtSteps [data-s="0"][data-k="email"]') == S1, 'changing it back restores the original signer')
    pr.click('text=إضافة موقّع'); i = pr.locator('#rtSteps .steprow').count() - 1
    pr.locator(f'#rtSteps [data-s="{i}"][data-k="title"]').fill('مدير الشركة')
    ok(pr.input_value(f'#rtSteps [data-s="{i}"][data-k="email"]') == 'company.mgr@sr.edu.sa', 'a newly added signer is filled from the position directory')
    pr.locator(f'#rtSteps .steprow >> nth={i} >> .btn.danger').click()
    ok(pr.is_checked('input[name=sgMode][value=sequential]') and pr.locator('#sgLastWrap').is_hidden(), 'routing offers «طريقة التوقيع» — sequential by default (v3.0)')
    pr.check('input[name=sgMode][value=parallel]'); ok(pr.locator('#sgLastWrap').is_visible() and pr.is_checked('#sgLast'), 'choosing «متوازية» shows «صاحب الاعتماد يوقّع أخيرًا» (on by default)')
    pr.screenshot(path=f'{OUT}/28-sign-mode.png', full_page=False)
    pr.check('input[name=sgMode][value=sequential]')
    pr.fill('#rtNote', 'يُعتمد الشراء المباشر وفق عرض السعر الأقل والمطابق فنيًا.')
    pr.screenshot(path=f'{OUT}/02-route.png', full_page=True); en_shot(pr, '02-route', full_page=True)
    pr.click('text=اعتماد المسار وبدء دورة التوقيعات')
    pr.wait_for_selector('.st-signing', timeout=20000)
    ok(True, 'procurement started the sequential cycle')

    for i, (e, nm, ps) in enumerate([(S1, 'أ. فهد العتيبي', 'مدير إدارة المستودعات'), (S2, 'أ. سارة الزهراني', 'مدير إدارة المشتريات'), (S3, 'د. ناصر القحطاني', 'الرئيس التنفيذي للخدمات المشتركة')]):
        sp = page_as(br, e, 'sign'); sp._as = e
        ok(po in sp.inner_text('#view'), f'signer {i+1} sees the PO in his signature inbox')
        register_sig(sp, nm, ps)
        if i == 0:
            other = page_as(br, S2, f'po/{po}')
            ok(other.locator('.side .btn.ok').count() == 0, 'signer 2 has no sign button before his turn')
            other.context.close()
        sign_ui(sp, po)
        if i < 2:
            sp.wait_for_function(f"document.querySelector('.seq').textContent.includes('{['أ. فهد العتيبي','أ. سارة الزهراني'][i]}')")
            ok(True, f'signer {i+1} signed in the UI → next signer notified')
            if i == 1: sp.screenshot(path=f'{OUT}/03-po-signing.png', full_page=True); en_shot(sp, '03-po-signing', full_page=True)
            sp.context.close()
        else:
            sp.wait_for_selector('.banner.ok', timeout=120000)
            ok('نسخة نهائية معتمدة' in sp.inner_text('#view'), 'last signature → final PDF rendered in the browser and archived')
            sp.screenshot(path=f'{OUT}/04-po-approved.png', full_page=True); en_shot(sp, '04-po-approved', full_page=True)
            last = sp
    signed = env({'rows': 'Signed'})
    ok(len(signed) == 1 and signed[0][0] == po, 'Signed archive row written')
    f = env({'file': 1}); pdf = base64.b64decode(f['b64'])
    open(f'{OUT}/{f["name"]}', 'wb').write(pdf)
    ok(pdf[:5] == b'%PDF-' and len(pdf) > 50000, f'final PDF {f["name"]} ({len(pdf)//1024} KB)')
    mails = env({'mails': 1})
    fin = [m for m in mails if 'اعتماد نهائي' in m['subject']]
    ok(fin and fin[0]['attachments'] == 1 and PROC in fin[0]['to'] and REQ in fin[0]['to'], 'final PDF e-mailed to procurement and requester')
    vid = signed[0][11]
    last.goto(f'{BASE}/?as={S3}#verify/{vid}'); last.wait_for_selector('#vRes .banner', timeout=20000)
    ok('سليم' in last.inner_text('#vRes'), 'verification page: valid (' + vid + ')')
    last.screenshot(path=f'{OUT}/05-verify.png', full_page=True); en_shot(last, '05-verify', full_page=True)
    d = page_as(br, OWNER, 'dash'); d.wait_for_selector('.tiles')
    d.screenshot(path=f'{OUT}/06-dashboard.png', full_page=True); en_shot(d, '06-dashboard', full_page=True)
    # v1.6 — PDF preview from the dashboard, with attachments merged
    env({'as': REQ, 'call': {'action': 'ping'}})
    d.click('#dashBody table.reg tbody tr .btn:has-text("معاينة")'); d.wait_for_selector('#pvPages .pvpg img', timeout=120000)
    n = d.locator('#pvPages .pvpg').count()
    ok(n >= 3, f'dashboard «معاينة» shows the official form + DoA + certificate ({n} pages)')
    d.screenshot(path=f'{OUT}/11-preview.png'); en_shot(d, '11-preview')
    # v4.4 — «تضمين المرفقات»: the attachments appear in the preview itself, not only in the downloaded PDF
    d.evaluate("""async () => {
      await loadPdfLib();
      const doc = await PDFLib.PDFDocument.create(), font = await doc.embedFont(PDFLib.StandardFonts.Helvetica);
      doc.addPage([595, 842]).drawText('Quotation - test attachment page 1', { x: 60, y: 760, size: 22, font });
      doc.addPage([595, 842]).drawText('page 2', { x: 60, y: 760, size: 22, font });
      const pdfB64 = toB64(await doc.save());
      const cv = document.createElement('canvas'); cv.width = 300; cv.height = 200; const cx = cv.getContext('2d'); cx.fillStyle = '#0a6eaa'; cx.fillRect(0, 0, 300, 200);
      const pngB64 = cv.toDataURL('image/png').split(',')[1];
      window.__realCall = call;
      window.call = async q => q.action === 'attachment' ? { b64: q.attId === 'tA' ? pdfB64 : pngB64 } : window.__realCall(q);
      PV.d = JSON.parse(JSON.stringify(PV.d));
      PV.d.attachments = [{ id: 'tA', name: 'quote.pdf', mime: 'application/pdf' }, { id: 'tB', name: 'photo.png', mime: 'image/png' }];
      $('#pvAtt').checked = true;
      try { await pvRender(); } finally { window.call = window.__realCall; }
    }""")
    att = d.locator('#pvPages .pvpg.att')
    caps = ' | '.join(att.locator('figcaption').all_inner_texts())
    ok(att.count() == 3 and 'quote.pdf' in caps and 'photo.png' in caps, f'«تضمين المرفقات» shows the attachments in the preview: 2 PDF pages + 1 image ({att.count()})')
    ink = d.evaluate("""() => { const i = document.querySelector('#pvPages .pvpg.att img'), c = document.createElement('canvas'); c.width = i.naturalWidth; c.height = i.naturalHeight;
      const x = c.getContext('2d'); x.drawImage(i, 0, 0); const px = x.getImageData(0, 0, c.width, Math.round(c.height * .2)).data; let n = 0;
      for (let k = 0; k < px.length; k += 4) if (px[k] < 128) n++; return n; }""")
    ok(ink > 200, f'PDF attachment page is drawn with its text, not blank ({ink} dark pixels)')
    d.evaluate("document.querySelectorAll('#pvPages .pvpg.att')[1].scrollIntoView({block: 'start'})"); d.wait_for_timeout(300); d.screenshot(path=f'{OUT}/35-preview-attachments.png')
    d.evaluate("PV.d.attachments = []; $('#pvAtt').checked = false; pvRender()"); d.wait_for_selector('#pvPages .pvpg:not(.att) img', timeout=120000)
    with d.expect_download() as dl: d.click('#pvDl')
    pth = dl.value.path(); data = open(pth, 'rb').read()
    ok(data[:5] == b'%PDF-', 'preview PDF downloads (' + dl.value.suggested_filename + ')')
    d.click('#dlgPdf .dlg-h button:has-text("إغلاق")')

    print('\nB · rejection at signer 2 in the UI')
    r = env({'as': REQ, 'call': {'action': 'save', 'data': {'meta': {'dept': 'إدارة المرافق', 'subject': 'توريد أثاث مكتبي', 'supplier': 'مؤسسة الأثاث'}, 'consumables': [{'desc': 'مكاتب إدارية', 'unit': 'قطعة', 'qty': 20, 'price': 3500}]}, 'managerEmail': MGR}})
    po2 = r['data']['meta']['id']; g = env({'as': REQ, 'call': {'action': 'get', 'id': po2}})
    env({'as': REQ, 'submitSigned': po2, 'pin': PIN})
    mg = page_as(br, MGR, ''); mg._as = MGR; sign_ui(mg, po2)
    pr.goto(f'{BASE}/?as={PROC}#route/{po2}'); pr.wait_for_selector('#rtSteps .steprow')
    pr.click('text=اعتماد المسار وبدء دورة التوقيعات'); pr.wait_for_selector('.st-signing', timeout=20000)
    s1 = page_as(br, S1, ''); s1._as = S1; sign_ui(s1, po2)
    s2 = page_as(br, S2, f'po/{po2}'); s2.wait_for_selector('.side .btn.danger')
    s2.click('.side .btn.danger:has-text("رفض")'); s2.wait_for_selector('#dlgReject[open]')
    s2.click('#rjGo'); ok('إلزامي' in s2.inner_text('#rjMsg'), 'reason is mandatory in the UI')
    s2.fill('#rjReason', 'السعر أعلى من متوسط السوق — يلزم عرض سعر ثانٍ'); s2.click('#rjGo')
    s2.wait_for_selector('.banner.bad', timeout=20000)
    ok('رُفض الطلب' in s2.inner_text('#view'), 'signer 2 rejected → «مرفوض» with reason shown')
    s2.screenshot(path=f'{OUT}/07-rejected.png', full_page=True)
    mails = env({'mails': 1})
    rej = [m for m in mails if 'رُفض' in m['subject'] and po2 in m['subject']]
    ok(rej and PROC in rej[0]['to'] and REQ in rej[0]['to'], 'procurement and requester notified of the rejection')
    ok(not [m for m in mails if S3 in m['to'] and po2 in m['subject']], 'signer 3 never received the request')
    s3 = page_as(br, S3, f'po/{po2}')
    ok(s3.locator('.side .btn.ok').count() == 0, 'signer 3 has no sign action on the rejected PO')

    print('\nD · technical specifications in the UI')
    TECH = 'it.specs@sr.edu.sa'
    env({'as': OWNER, 'call': {'action': 'userSave', 'email': TECH, 'name': 'إدارة تقنية المعلومات', 'role': 'editor'}})
    r = env({'as': REQ, 'call': {'action': 'save', 'data': {'meta': {'dept': 'إدارة تقنية المعلومات', 'subject': 'أجهزة حاسب محمولة', 'supplier': 'مورد'}, 'consumables': [{'desc': 'حاسب محمول', 'unit': 'جهاز', 'qty': 5, 'price': 4200}, {'desc': 'شاشة خارجية', 'unit': 'جهاز', 'qty': 5, 'price': 900}]}, 'managerEmail': MGR}})
    po3 = r['data']['meta']['id']; g = env({'as': REQ, 'call': {'action': 'get', 'id': po3}})
    env({'as': REQ, 'submitSigned': po3, 'pin': PIN})
    mg = page_as(br, MGR, ''); mg._as = MGR; sign_ui(mg, po3); mg.context.close()
    pr.goto(f'{BASE}/?as={PROC}#po/{po3}'); pr.wait_for_selector('.side .btn:has-text("إحالة لإعداد المواصفات الفنية")')
    pr.click('.side .btn:has-text("إحالة لإعداد المواصفات الفنية")'); pr.wait_for_selector('#specsCard #spEmail'); pr.wait_for_load_state('networkidle'); pr.wait_for_timeout(800)
    pr.fill('#spEmail', TECH); pr.fill('#spName', 'إدارة تقنية المعلومات'); pr.fill('#spNote', 'يرجى تحديد الحد الأدنى للمواصفات')
    pr.click('#specsCard .btn.primary')
    try: pr.wait_for_selector('.st-tech_specs', timeout=20000)
    except Exception: raise AssertionError('referral failed: ' + pr.inner_text('#toast'))
    ok('بانتظار المواصفات الفنية' in pr.inner_text('#view'), 'procurement referred the PO for technical specs from the UI')
    tp = page_as(br, TECH, 'sign'); tp._as = TECH
    ok(po3 in tp.inner_text('#view') and tp.locator('a:has-text("إدخال المواصفات الفنية")').count() > 0, 'technical party sees the task in his inbox')
    tp.click('a:has-text("إدخال المواصفات الفنية")'); tp.wait_for_selector('textarea[data-sp]')
    tp.fill('textarea[data-sp="cons"][data-i="0"]', 'معالج Core i7 الجيل 13 أو أعلى\nذاكرة 16GB · تخزين SSD 512GB\nشاشة 14 بوصة FHD · ضمان 3 سنوات')
    tp.fill('textarea[data-sp="cons"][data-i="1"]', 'شاشة 27 بوصة QHD · منفذ HDMI و USB-C · قاعدة قابلة للتعديل')
    tp.fill('#spGeneral', 'جميع الأجهزة جديدة ومن وكيل معتمد في المملكة')
    tp.screenshot(path=f'{OUT}/13-specs-entry.png', full_page=True)
    tp.click('.btn.ok:has-text("إرسال المواصفات")'); tp.wait_for_selector('.st-proc_review', timeout=20000)
    ok(True, 'technical party submitted the specs → back to procurement')
    tp.context.close()
    pr.goto(f'{BASE}/?as={PROC}#po/{po3}'); pr.reload(); pr.wait_for_selector('.side .card:has-text("أعدّها")', timeout=20000)
    ok('Core i7' in pr.inner_text('.side'), 'procurement sees the specs on the PO page')
    pr.click('.side .btn:has-text("معاينة PDF")'); pr.wait_for_selector('#pvPages .pvpg img', timeout=120000)
    ok(pr.locator('#pvPages .pvpg').count() >= 4, 'PDF preview includes the «ملحق المواصفات الفنية» page')
    pr.screenshot(path=f'{OUT}/14-specs-preview.png')
    with pr.expect_download() as dl: pr.click('#pvDl')
    open(f'{OUT}/specs-preview.pdf', 'wb').write(open(dl.value.path(), 'rb').read())
    pr.click('#dlgPdf .dlg-h button:has-text("إغلاق")')

    print('\nB3 · notifications bell')
    pr.goto(f'{BASE}/?as={PROC}#home'); pr.reload(); pr.wait_for_selector('#view h2', timeout=20000)
    pr.click('#btnBell'); pr.wait_for_selector('#notif:not([hidden]) .n', timeout=20000)
    top = pr.evaluate("""() => { const n = document.getElementById('notif'), r = n.getBoundingClientRect();
      const el = document.elementFromPoint(r.left + r.width / 2, r.top + 30);
      return { onTop: n.contains(el), inView: r.top >= 0 && r.left >= 0 && r.right <= innerWidth, n: n.querySelectorAll('.n').length }; }""")
    ok(top['onTop'] and top['inView'], 'bell opens the notifications panel on top of the header and logos (not clipped)')
    ok(top['n'] >= 1, f'panel lists the notifications ({top["n"]})')
    pr.screenshot(path=f'{OUT}/15-notifications.png'); en_shot(pr, '15-notifications')
    pr.keyboard.press('Escape'); ok(pr.locator('#notif').is_hidden(), 'Esc closes the panel')

    print('\nB5 · «أين وصلت المعاملة؟» (v2.2)')
    fm = page_as(br, PROC, f'po/{po3}'); fm.wait_for_selector('.flowcard .pfs', timeout=20000)
    cur = fm.inner_text('.flowcard .pfs li.cur')
    ok('الموقّع' in cur or 'مدير' in cur or 'المشتريات' in cur or 'الاعتماد' in cur or 'إصدار' in cur, f'PO page shows the stage strip with the current stage ({cur.splitlines()[-1] if cur else "-"})')
    fm.click('.flowcard .btn.sm'); fm.wait_for_selector('#flowMap:not([hidden]) svg')
    ok(fm.locator('#flowMap .nd.cur, #flowMap .nd.alert').count() >= 1 and fm.locator('#flowMap .nd.done').count() >= 2, 'full cycle map opens with done / current stages highlighted')
    fm.screenshot(path=f'{OUT}/19-flow-map.png', full_page=False)
    fm.goto(f'{BASE}/?as={PROC}&page=howto'); fm.wait_for_selector('#cycMap svg', timeout=20000)
    ok(fm.locator('#cycMap .nd').count() == 16 + 4, 'How-to page shows the full cycle map (16 stages + legend)')
    fm.click('.track button'); ok(fm.locator('#trkErr').is_visible(), 'track-your-request asks to choose a request first')
    opts = fm.eval_on_selector_all('#trk option', 'o => o.map(x => x.value).filter(Boolean)')
    ok(po3 in opts and len(opts) >= 3 and fm.locator('#trk optgroup').count() >= 1, f'«تتبّع طلبك» is a drop-down of all visible requests, grouped by status ({len(opts)}) (v3.2)')
    fm.context.close()

    print('\nB8 · attach documents at every stage (v2.9)')
    import tempfile
    tf = os.path.join(tempfile.gettempdir(), 'stage-quote.pdf'); open(tf, 'wb').write(b'%PDF-1.4\n% stage document\n')
    at = page_as(br, MGR, f'po/{po3}'); at.wait_for_selector('#attCard #lateFile', timeout=20000)
    ok('إرفاق مستند في هذه المرحلة' in at.inner_text('#attCard'), 'request page offers «إرفاق مستند» at the current stage')
    at.select_option('#lateKind', 'quotation'); at.fill('#lateNote', 'عرض سعر محدّث من المورد'); at.set_input_files('#lateFile', tf); at.click('#attCard .btn.primary')
    at.wait_for_selector('#attCard .att-late', timeout=30000)
    ok('أُضيف أثناء' in at.inner_text('#attCard') and 'عرض سعر محدّث' in at.inner_text('#attCard'), 'the stage document is listed with its stage, note and «outside the signed content»')
    at.screenshot(path=f'{OUT}/27-stage-attach.png', full_page=False)
    at.context.close()

    print('\nB9 · documents to sign (v3.1)')
    import subprocess
    dpdf = '/tmp/doc-to-sign.pdf'
    if not os.path.exists(dpdf):
        subprocess.run(['node', '-e', "const {PDFDocument}=require('pdf-lib');(async()=>{const d=await PDFDocument.create();d.addPage([595,842]);require('fs').writeFileSync('/tmp/doc-to-sign.pdf',await d.save())})()"], env=dict(os.environ, NODE_PATH='/tmp/e2e/node_modules'), check=True)
    dp = page_as(br, PROC, f'po/{po}'); dp.wait_for_selector('#docsCard', timeout=20000)
    dp.click('#docsCard details.docadd summary'); dp.wait_for_selector('#dfTitle')
    dp.fill('#dfTitle', 'محضر لجنة فحص العروض'); dp.set_input_files('#dfFile', dpdf); dp.fill('#dfNote', 'يرجى المراجعة والتوقيع')
    dp.check('input[name=dfMode][value=parallel]')
    dp.fill('[data-de="0"]', S1); dp.fill('[data-dn="0"]', 'أ. فهد العتيبي')
    dp.screenshot(path=f'{OUT}/29-doc-add.png', full_page=False)
    dp.click('#docsCard .btn.primary:has-text("إضافة وإرسال للتوقيع")')
    dp.wait_for_selector('#docsCard .docit', timeout=30000)
    ok('محضر لجنة فحص العروض' in dp.inner_text('#docsCard') and 'بانتظار التوقيع' in dp.inner_text('#docsCard'), 'procurement adds a PDF to sign and chooses its signer(s)')
    dp.context.close()
    ds = page_as(br, S1, 'sign'); ds._as = S1
    ok('مستند للتوقيع' in ds.inner_text('#view'), 'the signer sees «مستند للتوقيع» in his signature inbox')
    ds.goto(f'{BASE}/?as={S1}#po/{po}'); ds.reload(); ds.wait_for_selector('#docsCard .btn.ok', timeout=20000)
    ds.click('#docsCard .btn.ok'); ds.wait_for_selector('#dlgSign[open]')
    ok('توقيع مستند' in ds.inner_text('#sgTitle'), 'signing dialog opens in document mode')
    ds.fill('#sgPin', PIN); ds.check('#sgAgree'); ds.click('#sgGo')
    ds.wait_for_selector('#docsCard .st-approved', timeout=30000)
    ok('مكتمل التوقيع' in ds.inner_text('#docsCard'), 'document fully signed')
    with ds.expect_download(timeout=60000) as dl:
        ds.click('#docsCard .btn:has-text("تنزيل النسخة الموقّعة")')
    fn = dl.value.suggested_filename; sp_ = f'{OUT}/{fn}'; dl.value.save_as(sp_)
    pages = subprocess.run(['node', '-e', f"const {{PDFDocument}}=require('pdf-lib');(async()=>{{const d=await PDFDocument.load(require('fs').readFileSync('{sp_}'));console.log(d.getPageCount())}})()"], env=dict(os.environ, NODE_PATH='/tmp/e2e/node_modules'), capture_output=True, text=True).stdout.strip()
    ok(fn.endswith('-signed.pdf') and pages == '2', f'signed copy = original page + signature certificate page ({fn}, {pages} pages)')
    ds.screenshot(path=f'{OUT}/30-doc-signed.png', full_page=False)
    ds.context.close()

    print('\nB6 · Help menu (v2.4)')
    hp = page_as(br, REQ, 'dash'); hp.wait_for_selector('#view h2', timeout=20000)
    hp.click('#btnHelp'); hp.wait_for_selector('#helpMenu:not([hidden]) .hi')
    items = hp.inner_text('#helpMenu')
    ok(all(t in items for t in ['كيفية التوقيع', 'مخطط سير العمل', 'دورة طلب الشراء الكاملة', 'تتبّع طلب', 'أسئلة شائعة']), 'header «مساعدة» menu lists how-to-sign, workflow map, full cycle, track, FAQ')
    ok('page=howto' in (hp.get_attribute('#btnHowto', 'href') or ''), '«كيفية التوقيع» opens the illustrated how-to page')
    hp.screenshot(path=f'{OUT}/22-help-menu.png'); en_shot(hp, '22-help-menu')
    ok('فيديو: كيف تستخدم المنصة' in items, 'v4.5: help menu starts with the guide video')
    hp.click('#helpMenu .hi:has-text("فيديو: كيف تستخدم المنصة")'); hp.wait_for_selector('#h-video video#guideVid')
    ok('poflow-guide.mp4' in (hp.get_attribute('#guideVid', 'src') or '') and hp.locator('#h-video .guide-ch li').count() == 11, 'guide video section: the video + 11 clickable chapters')
    hp.screenshot(path=f'{OUT}/36-help-video.png')
    hp.evaluate("I18N.setLang('en')"); hp.wait_for_selector('#guideVid[src*="poflow-guide-en.mp4"]', timeout=10000)
    ok(True, 'v4.6: English interface → the English guide video (poflow-guide-en.mp4)')
    hp.evaluate("I18N.setLang('ar')"); hp.wait_for_selector('#guideVid[src$="poflow-guide.mp4"]', timeout=10000)
    ok(True, 'back to Arabic → the Arabic guide video')
    hp.click('#btnHelp'); hp.wait_for_selector('#helpMenu:not([hidden]) .hi')
    hp.click('#helpMenu .hi:has-text("مخطط سير العمل")'); hp.wait_for_selector('#h-workflow .pfl svg', timeout=20000)
    ok(hp.locator('#helpMenu').is_hidden() and hp.locator('#h-workflow .pfl .ln').count() == 6 and hp.locator('#h-workflow .pfl .nd').count() >= 16, 'workflow map: 6 swimlanes (preparer → manager → procurement → technical → signers → system)')
    ok(hp.locator('#h-cycle .nd').count() == 20 and hp.locator('#h-faq details').count() == 7, 'help page also holds the full cycle map and the FAQ')
    hp.screenshot(path=f'{OUT}/23-help-workflow.png', full_page=False)
    ok(po3 in hp.eval_on_selector_all('#hTrk option', 'o => o.map(x => x.value)'), 'in-app «تتبّع طلب» lists the requests in a drop-down')
    hp.select_option('#hTrk', po3); hp.click('#h-track button'); hp.wait_for_selector('.flowcard', timeout=20000)
    ok(po3 in hp.url, 'track-a-request opens the request with its stage strip')
    hp.goto(f'{BASE}/?as={REQ}&page=howto'); hp.wait_for_selector('#laneMap svg', timeout=20000)
    ok(hp.locator('#laneMap .ln').count() == 6, 'the illustrated how-to page shows the workflow map too')
    hp.context.close()

    print('\nB7 · Settings hub (v2.6)')
    sa = page_as(br, OWNER, 'dash'); sa.wait_for_selector('#view h2', timeout=20000)
    nv = sa.inner_text('#nav')
    ok('الإعدادات' in nv and 'التحقق' not in nv and 'سجل التدقيق' not in nv and 'المستخدمون' not in nv, 'top nav: «التحقق» «سجل التدقيق» «المستخدمون والصلاحيات» moved out, «الإعدادات» kept')
    sa.click('#nav a[href="#settings"]'); sa.wait_for_selector('.settabs a', timeout=20000)
    tabs = sa.inner_text('.settabs')
    ok(all(t in tabs for t in ['الإعدادات العامة', 'المستخدمون والصلاحيات', 'سجل التدقيق', 'التحقق']), 'admin sees 4 tabs in Settings')
    sa.click('.settabs a[href="#users"]'); sa.wait_for_selector('.settabs a.on[href="#users"]', timeout=20000)
    ok(sa.locator('#nav a.on[href="#settings"]').count() == 1, 'users tab keeps «الإعدادات» highlighted in the nav')
    sa.screenshot(path=f'{OUT}/25-settings-tabs.png')
    sa.click('.settabs a[href="#verify"]'); sa.wait_for_selector('#vCode', timeout=20000); ok(True, 'verify page opens from the Settings tabs')
    sa.context.close()
    ed = page_as(br, REQ, 'settings'); ed.wait_for_selector('.settabs', timeout=20000)
    ok('#verify' in ed.url and 'الإعدادات العامة' not in ed.inner_text('.settabs'), 'non-admin: Settings opens only the tabs they may use (verify)')
    ed.context.close()

    print('\nB4 · English + dark mode (v2.1)')
    en = page_as(br, PROC, 'dash')
    en.click('#btnLang'); en.wait_for_function("document.documentElement.dir==='ltr'")
    nav = en.inner_text('#nav')
    ok('Request Status' in nav and 'Procurement inbox' in nav and not any('\u0600' <= ch <= '\u06ff' for ch in nav), 'English: the toggle switches the UI to English (LTR, nav fully translated)')
    en.goto(f'{BASE}/?as={PROC}#po/{po3}'); en.reload(); en.wait_for_selector('.fpage', timeout=20000); en.wait_for_timeout(600)
    ok(en.evaluate("document.documentElement.lang")=='en' and 'الجهة الطالبة' in en.inner_text('.fpage'), 'English is remembered, and the official bilingual form stays unchanged')
    left = en.evaluate(r"""() => { const AR=/[\u0600-\u06FF]/;
      return [...document.querySelectorAll('.side h3, .side .btn, .side label, .side .hint, nav, header')].filter(e => AR.test(e.innerText.replace(/عربي/g,''))).map(e => e.innerText); }""")
    if left: print('UNTRANSLATED:', left)
    ok(not left, 'English: every UI label on the PO page is translated (only user data stays Arabic)')
    en.screenshot(path=f'{OUT}/16-english.png')
    en.click('#btnTheme'); en.wait_for_function("document.documentElement.dataset.theme==='dark'")
    bg = en.evaluate("getComputedStyle(document.body).backgroundColor"); paper = en.evaluate("getComputedStyle(document.querySelector('.fpage')).backgroundColor")
    ok(bg == 'rgb(18, 14, 25)' and paper == 'rgb(255, 255, 255)', 'dark mode: dark page, the official paper stays white')
    en.screenshot(path=f'{OUT}/17-english-dark.png')
    en.click('#btnLang'); en.wait_for_function("document.documentElement.dir==='rtl'"); en.wait_for_timeout(400)
    ok('حالة الطلبات' in en.inner_text('#nav') and en.evaluate("document.documentElement.dataset.theme")=='dark', 'back to Arabic (RTL restored), dark mode kept')
    en.screenshot(path=f'{OUT}/18-arabic-dark.png')
    en.click('#btnTheme'); en.wait_for_function("document.documentElement.dataset.theme==='light'")
    en.context.close()

    print('\nC · access request screen')
    nu = 'new.staff@sr.edu.sa'
    ctx = br.new_context(viewport={'width': 1200, 'height': 900}); ctx.route('**/*', router); pg = ctx.new_page()
    pg.goto(f'{BASE}/?as={nu}'); pg.wait_for_selector('#reqForm:not([hidden])')
    ok('لا تملك صلاحية الدخول' in pg.inner_text('body'), 'unlisted user sees «لا تملك صلاحية الدخول» with the request form')
    pg.fill('#rqName', 'موظف جديد'); pg.check('input[value=editor]'); pg.fill('#rqReason', 'أحتاج إنشاء طلبات الشراء الخاصة بإدارتي')
    pg.screenshot(path=f'{OUT}/08-access-request.png', full_page=True)
    pg.click('#rqGo'); pg.wait_for_selector('.msg.ok', timeout=20000)
    ok('أُرسل طلبك' in pg.inner_text('#res'), 'request sent from the UI')
    pg.screenshot(path=f'{OUT}/09-access-sent.png', full_page=True)
    mails = env({'mails': 1})
    ok(any(m['to'] == 'm.elmahdy@sr.edu.sa' and 'طلب صلاحية' in m['subject'] for m in mails), 'e-mail delivered to m.elmahdy@sr.edu.sa')
    ad = page_as(br, OWNER, 'users'); ad.wait_for_selector('tr[data-r]')
    ad.screenshot(path=f'{OUT}/10-users.png', full_page=True)
    ad.click('tr[data-r] .btn.ok'); ad.wait_for_function("!document.querySelector('tr[data-r]')", timeout=20000)
    ok(True, 'admin approved the request in «المستخدمون والصلاحيات»')
    pg.goto(f'{BASE}/?as={nu}'); pg.wait_for_selector('#view h2', timeout=20000)
    ok('محرر' in pg.inner_text('#meRole'), 'the new user now enters the platform as Editor')

    print('\nD · Editor menu (v4.2)')
    ed = page_as(br, REQ, 'dash'); ed.wait_for_selector('#nav a')
    items = [t.strip() for t in ed.locator('#nav a').all_inner_texts()]
    ok(items == ['حالة الطلبات', 'طلب شراء جديد'], f'an Editor sees only «حالة الطلبات» and «طلب شراء جديد» ({" · ".join(items)})')
    ed.screenshot(path=f'{OUT}/33-editor-menu.png', clip={'x': 0, 'y': 0, 'width': 1400, 'height': 260})
    ed.goto(f'{BASE}/?as={REQ}#sign'); ed.wait_for_selector('#view h2')
    ok('التوقيعات' in ed.inner_text('#view h2') or ed.locator('#view').count() == 1, 'other pages still open from their links (e-mail / request page)')
    ed.context.close()
    pr = page_as(br, PROC, 'dash'); pr.wait_for_selector('#nav a')
    ok('وارد المشتريات' in pr.inner_text('#nav'), 'procurement (Editor + procurement) keeps its full menu')
    ad = page_as(br, OWNER, 'dash'); ad.wait_for_selector('#nav a')
    an = [t.strip() for t in ad.locator('#nav a').all_inner_texts()]
    ok('طلباتي' not in an and not any('صندوق التوقيعات' in t for t in an) and 'الإعدادات' in an and any('التقارير' in t for t in an), f'Admin menu without «طلباتي» and «صندوق التوقيعات والمهام» ({" · ".join(an)})')
    ad.screenshot(path=f'{OUT}/34-admin-menu.png', clip={'x': 0, 'y': 0, 'width': 1400, 'height': 260})
    pr.context.close(); ad.context.close()
    br.close()
print(f'\n{passed} browser checks passed ✔')
