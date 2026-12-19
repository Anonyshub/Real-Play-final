import json, sys
from playwright.sync_api import sync_playwright

BASE = "http://localhost:3199"

def audit_page(page, name):
    return page.evaluate("""(name) => {
      function parse(s){ const m=(s||'').match(/[\d.]+/g); if(!m||m.length<3) return null; return {r:+m[0],g:+m[1],b:+m[2],a:m.length>3?+m[3]:1}; }
      function lum(c){ function f(x){x=x/255; return x<=0.03928?x/12.92:Math.pow((x+0.055)/1.055,2.4);} return 0.2126*f(c.r)+0.7152*f(c.g)+0.0722*f(c.b); }
      function ratio(fg,bg){ const L1=lum(fg),L2=lum(bg); const lighter=Math.max(L1,L2), darker=Math.min(L1,L2); return (lighter+0.05)/(darker+0.05); }
      function effectiveBg(el){
        let e=el;
        while(e && e !== document.documentElement){
          const cs=getComputedStyle(e);
          const bg=parse(cs.backgroundColor);
          if(bg && bg.a >= 0.95) return bg;
          e=e.parentElement;
        }
        return {r:8,g:11,b:16,a:1};
      }
      function isVisible(el){
        const cs=getComputedStyle(el); if(cs.display==='none'||cs.visibility==='hidden'||+cs.opacity===0) return false;
        const r=el.getBoundingClientRect(); if(r.width<=0||r.height<=0) return false;
        if(r.bottom < -20 || r.top > window.innerHeight+40) return false;
        return true;
      }
      const walker=document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const fails=[]; let checked=0;
      while(walker.nextNode()){
        const node=walker.currentNode; const text=(node.textContent||'').trim(); if(!text) continue;
        const el=node.parentElement; if(!el) continue;
        if(!isVisible(el)) continue;
        const cs=getComputedStyle(el);
        const fg=parse(cs.color); const bg=effectiveBg(el);
        if(!fg||!bg) continue;
        const r=ratio(fg,bg);
        const size=parseFloat(cs.fontSize)||12;
        const weight=parseInt(cs.fontWeight)||400;
        const large = size >= 18 || (size >= 14 && weight >= 700);
        const limit = large ? 3 : 4.5;
        checked++;
        if(r < limit){
          fails.push({name, text:text.slice(0,50), ratio:+r.toFixed(2), limit, fg:cs.color, bg:cs.backgroundColor, tag:el.tagName.toLowerCase(), cls:(el.className&&el.className.toString?el.className.toString().slice(0,50):'')});
        }
      }
      return {name, checked, fails};
    }""", name)

def main():
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width":390,"height":844}, user_agent="Mozilla/5.0 (Linux; Android 13) RealPlayAndroid/1.6.1 UserApp/9 Chrome/120 Mobile Safari/537.36 (wv)")
        page = context.new_page()
        def handle(route, req):
            url=req.url
            if "/api/app-download" in url:
                return route.fulfill(status=200, content_type="application/json", body=json.dumps({"available":True,"version_name":"1.6.1","version_code":9,"file_size":2675882,"release_date":"2026-12-17","package_id":"com.realplay.user","apk_url":BASE+"/api/downloads/RealPlay-User.apk"}))
            if "/api/my/profile" in url:
                return route.fulfill(status=200, content_type="application/json", body=json.dumps({"id":"u1","username":"Test","phone":"9999999999","wallet_balance":100,"email_verified":True}))
            if "/api/my/wallet" in url:
                return route.fulfill(status=200, content_type="application/json", body=json.dumps({"balance":100,"transactions":[]}))
            if "/api/games" in url:
                return route.fulfill(status=200, content_type="application/json", body=json.dumps([]))
            if "/api/banners" in url:
                return route.fulfill(status=200, content_type="application/json", body=json.dumps([]))
            if "/api/tournaments" in url:
                return route.fulfill(status=200, content_type="application/json", body=json.dumps([]))
            if "/api/settings" in url:
                return route.fulfill(status=200, content_type="application/json", body=json.dumps({"success":True,"settings":{}}))
            if "/api/notifications" in url:
                return route.fulfill(status=200, content_type="application/json", body=json.dumps([]))
            if "/api/" in url:
                return route.fulfill(status=200, content_type="application/json", body=json.dumps({}))
            return route.continue_()
        context.route("**/*", handle)
        results=[]
        for route in ["#home","#page/wallet","#matches/upcoming","#page/profile"]:
            page.goto(BASE + "/user/" + route, wait_until="domcontentloaded", timeout=20000)
            page.wait_for_timeout(1200)
            results.append(audit_page(page, "user:"+route))
        page.goto(BASE + "/admin/#login", wait_until="domcontentloaded", timeout=20000)
        page.wait_for_timeout(1200)
        results.append(audit_page(page, "admin:login"))
        context.close(); browser.close()
    total_checked=sum(r.get("checked",0) for r in results)
    total_fails=sum(len(r.get("fails",[])) for r in results)
    out={"total_checked":total_checked,"total_fails":total_fails,"pages":results}
    open("qa/contrast_report.json","w",encoding="utf-8").write(json.dumps(out, indent=2, ensure_ascii=False))
    print(json.dumps({"total_checked":total_checked,"total_fails":total_fails}))
    for r in results:
        for f in r.get("fails",[])[:15]:
            print("FAIL", r["name"], f["ratio"], "<", f["limit"], "|", f["tag"], "|", repr(f["text"][:40]), "| fg:", f["fg"], "| bg:", f["bg"])
    sys.exit(1 if total_fails else 0)

if __name__ == "__main__":
    main()
