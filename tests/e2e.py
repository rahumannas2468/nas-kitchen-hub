# End-to-end test of the server edition (run with the server on :8090)
import json, subprocess, time, os, urllib.request
from playwright.sync_api import sync_playwright
U='http://localhost:8090/'
errs=[]
def ctx(b):
    c=b.new_context(viewport={'width':1360,'height':860}); pg=c.new_page()
    pg.on('pageerror',lambda e: errs.append(str(e))); pg.on('console',lambda m: errs.append(m.text) if m.type=='error' and 'Failed to load resource' not in m.text else None)
    pg.goto(U); pg.wait_for_selector('#loginBtn'); return pg
def login(pg,u,p):
    pg.fill('input[name=u]',u); pg.fill('input[name=p]',p); pg.click('#loginBtn'); pg.wait_for_selector('main',timeout=20000); pg.wait_for_timeout(300)
def go(pg,h): pg.evaluate(f"navigate('{h}')"); pg.wait_for_timeout(250)
def ok(pg,f={}):
    for k,v in f.items():
        el=pg.locator(f'.modal [name="{k}"]'); (el.select_option(v) if el.evaluate('e=>e.tagName')=='SELECT' else el.fill(v))
    pg.click('.modal [data-ok]'); pg.wait_for_timeout(400)
def settle(pg): pg.wait_for_function("!document.getElementById('srvStatus')||document.getElementById('srvStatus').textContent!=='"+"Saving…"+"'",timeout=10000); pg.wait_for_timeout(300)
with sync_playwright() as p:
    b=p.chromium.launch()
    A=ctx(b); login(A,'admin','Admin#2026')
    pass
    # create users through UI
    go(A,'#/users')
    A.click('[data-act=newUser]'); ok(A,{'name':'Chef Ravi','username':'chef1','role':'chef','pw':'Chef#2026'})
    A.click('[data-act=newUser]'); ok(A,{'name':'Accountant Ahmad','username':'acc1','role':'accountant','pw':'Acc#20266'})
    A.wait_for_timeout(800); users=A.evaluate("DB.users.map(u=>u.username)"); print('users',users); assert 'chef1' in users and 'acc1' in users
    # bad login
    C=ctx(b); assert 'Demo:' not in C.inner_text('body'); C.fill('input[name=u]','chef1'); C.fill('input[name=p]','wrong'); C.click('#loginBtn'); C.wait_for_timeout(800); assert 'Wrong username' in C.inner_text('#loginErr')
    login(C,'chef1','Chef#2026'); print('chef role', C.evaluate("me().role"))
    X=ctx(b); login(X,'acc1','Acc#20266')
    # admin: customer + packing rule
    go(A,'#/customers'); A.click('[data-act=custForm]') if A.locator('[data-act=custForm]').count() else None
    cid=A.evaluate("""(()=>{ const c={id:nextId('C'),name_ar:'شركة الاختبار',name_en:'Test Co',ctype:'company',active:true}; DB.customers.push(c); audit('create','customer',c.id,c.name_en); persist(); return c.id; })()"""); settle(A)
    A.evaluate(f"""(()=>{{ DB.packing.rules['{cid}']={{mode:'per_portion',amount:1.5,kitId:''}}; persist(); }})()"""); settle(A)
    # chef sees customer after poll and creates order
    C.wait_for_timeout(9000); assert C.evaluate(f"!!DB.customers.find(c=>c.id==='{cid}')"), 'poll did not bring customer'
    oid=C.evaluate(f"""(()=>{{ const id=nextId('O'); DB.orders.push({{id,type:'customer',customerId:'{cid}',roomNo:'',guestName:'',date:todayStr(),time:'12:00',lines:[{{dishId:'D01',qty:10,price:23}}],allergy:'',note:'',status:'confirmed',createdBy:me().name,createdAt:nowISO(),history:[],roomCharge:null}}); audit('create','order',id); persist(); render(); return id; }})()"""); settle(C)
    print('order',oid, C.evaluate(f"JSON.stringify(DB.orders.find(o=>o.id==='{oid}').packing)"))
    X.wait_for_timeout(9000); tot=X.evaluate(f"orderTotals(DB.orders.find(o=>o.id==='{oid}')).ex"); print('acc sees total',tot); assert tot==245
    # server-side checks (direct API with chef session)
    r=C.evaluate("""fetch('/api/sync',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({singles:[{key:'settings',json:{vat:0,targetFC:0.3,currency:'SAR'},baseVer:1}]})}).then(r=>r.status)"""); print('chef edits settings ->',r); assert r==403
    r=C.evaluate("""fetch('/api/sync',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({records:[{coll:'dishes',id:'D01',json:{...DB.dishes.find(d=>d.id==='D01'),price:1},baseVer:1}]})}).then(r=>r.status)"""); print('chef changes price ->',r); assert r==403
    r=C.evaluate("""fetch('/api/sync',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({records:[{coll:'ingredients',id:'I001',json:null,baseVer:1}]})}).then(r=>r.status)"""); print('chef deletes ingredient ->',r); assert r==403
    r=C.evaluate("""fetch('/api/users',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'hack',name:'x',role:'admin',password:'12345678'})}).then(r=>r.status)"""); print('chef creates admin ->',r); assert r==403
    r=C.evaluate("""fetch('/api/sync',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({audit:[{action:'approve',entity:'invoice',ref:'X',userName:'Someone Else',userId:'U1'}]})}).then(r=>r.json())"""); 
    last=A.evaluate("fetch('/api/changes?since=0&audit=0').then(r=>r.json()).then(d=>d.audit.find(a=>a.ref==='X'))"); print('forged audit stored as',last['userName']); assert last['userName']=='Chef Ravi'
    # chef cannot approve an invoice they created (simulate)
    inv=C.evaluate("""(()=>{ const id=nextId('INV'); DB.invoices.push({id,status:'submitted',lines:[],createdById:me().id,createdBy:me().name,submittedById:me().id,history:[]}); persist(); return id; })()"""); settle(C)
    r=C.evaluate(f"""fetch('/api/changes?since=0').then(r=>r.json()).then(d=>{{ const rec=d.records.find(x=>x.coll==='invoices'&&x.id==='{inv}'); return fetch('/api/sync',{{method:'POST',headers:{{'Content-Type':'application/json'}},body:JSON.stringify({{records:[{{coll:'invoices',id:'{inv}',json:{{...rec.json,status:'posted',approvedById:me().id}},baseVer:rec.ver}}]}})}}).then(r=>r.status); }})""") ; print('chef approves own invoice ->',r); assert r==403
    # conflict: admin and accountant edit same ingredient
    X.wait_for_timeout(9000)
    A.evaluate("(()=>{ const i=ING('I001'); i.minStock=5; persist(); })()"); settle(A)
    X.evaluate("(()=>{ const i=ING('I001'); i.minStock=9; persist(); })()"); X.wait_for_timeout(1500)
    v=X.evaluate("ING('I001').minStock"); print('after conflict accountant sees',v); assert v==5
    # unauthenticated
    st=urllib.request.urlopen(urllib.request.Request(U+'api/health')).status; assert st==200
    try: urllib.request.urlopen(U+'api/state'); assert False
    except urllib.error.HTTPError as e: assert e.code==401; print('anon state -> 401')
    # reload keeps session; logout
    C.reload(); C.wait_for_selector('main',timeout=20000); C.wait_for_timeout(1500); assert C.evaluate("me()&&me().username")=='chef1'
    C.click('[data-act=logout]'); C.wait_for_selector('#loginBtn'); print('logout ok')
    # deactivate chef -> sessions dropped
    A.evaluate("(()=>{ const u=DB.users.find(x=>x.username==='chef1'); ACTIONS.toggleUser({id:u.id}); })()"); A.wait_for_timeout(800)
    C2=ctx(b); C2.fill('input[name=u]','chef1'); C2.fill('input[name=p]','Chef#2026'); C2.click('#loginBtn'); C2.wait_for_timeout(800); assert 'Wrong username' in C2.inner_text('#loginErr'); print('inactive user blocked')
    print('ERRORS',[e for e in errs if 'status of 40' not in e]); print('ALL OK')
