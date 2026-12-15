"""Optional Playwright + Docker check. Run against a dedicated local build-serve."""
import json
import os
import subprocess
import tempfile
import uuid
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

url = "http://127.0.0.1:" + str(int(os.environ.get("TC_WEB_PORT", "4820")))
arch = os.environ.get("TC_TEST_PLATFORM") or subprocess.check_output(
    ["docker", "version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"], text=True
).strip()
tag = "tc-web-check-" + uuid.uuid4().hex + ":1"


def check(page, src):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(url, wait_until="networkidle")
    print("Browser", page.title(), arch, flush=True)
    page.set_default_timeout(20000)
    page.fill("#source", str(src))
    page.click("#scan")
    page.select_option("#service", "api")
    expect(page.locator("#scan-hint")).to_contain_text("服务目录 api")
    build = page.locator("#build")
    expect(build).to_be_disabled()

    def field(name):
        return page.locator(f'#plan-list [data-key="{name}"]')

    field("startCommand").fill("node app.cjs")
    field("port").fill("99999")
    expect(build).to_be_disabled()
    field("port").fill("8182")
    field("platform").select_option(arch)
    field("tag").fill(tag)
    field("healthPath").fill("/health")
    field("testCommand").fill('test "$DEMO_MARK" = yes')
    expect(build).to_be_enabled()
    print("PASS service selection, missing command and port validation", flush=True)

    def job():
        job_id = page.inner_text("#job-id")
        return page.request.get(f"{url}/api/jobs/{job_id}").json()

    build.click()
    retry = page.locator('[data-action="retry"]')
    expect(retry).to_be_visible(timeout=150000)
    first = job()
    assert first["report"]["failedAt"] == "smoke", first
    retry.click()
    expect(page.locator("#job-id")).not_to_have_text(first["id"])
    expect(retry).to_be_visible(timeout=150000)
    again = job()
    assert again["report"]["smoke"]["target"] == "/health", again
    print("PASS unchanged retry keeps HTTP /health", flush=True)
    page.once("dialog", lambda dialog: dialog.accept(str(src / "test.env")))
    page.click('[data-action="retry-env"]')
    expect(page.locator("#subtitle")).to_contain_text(tag, timeout=150000)
    final = job()
    assert final["report"]["smoke"]["detail"] == "HTTP 200", final
    assert final["report"]["test"]["code"] == 0, final
    print("PASS env retry HTTP 200 and container test", flush=True)
    field("testCommand").fill("sleep 90")
    build.click()
    expect(page.locator("#log")).to_contain_text("sleep 90", timeout=150000)
    page.click("#cancel")
    expect(page.locator("#decide-title")).to_have_text("构建已中断", timeout=30000)
    assert job()["status"] == "cancelled"
    assert not subprocess.check_output(["docker", "ps", "-aq", "--filter", "ancestor=" + tag]).strip()
    assert not errors, errors
    print("PASS cancellation, no residual containers or JS errors", flush=True)


with tempfile.TemporaryDirectory(prefix="tc-web-check-") as folder, sync_playwright() as pw:
    src = Path(folder)
    (src / "api").mkdir()
    (src / "ui").mkdir()
    (src / "ui/index.html").write_text("<html>ui</html>")
    (src / "test.env").write_text("DEMO_MARK=yes\n")
    (src / "api/package.json").write_text(json.dumps({"name": "demo", "version": "1.0.0"}))
    (src / "api/app.cjs").write_text("""
if (!process.env.DEMO_MARK) { console.error('Missing DEMO_MARK'); process.exit(1); }
require('http').createServer((req,res) => {
  if (req.url !== '/health') res.statusCode = 404;
  res.end('ok');
}).listen(8182,'0.0.0.0');
""")
    browser = pw.chromium.launch(headless=True, channel=os.environ.get("TC_BROWSER"))
    page = browser.new_page()
    try:
        check(page, src)
    except Exception:
        print(page.locator("body").inner_text()[-1500:])
        raise
    finally:
        browser.close()
        if subprocess.check_output(["docker", "image", "ls", "-q", "--filter", "reference="+tag]).strip():
            subprocess.run(["docker", "image", "rm", tag], check=True, stdout=subprocess.DEVNULL)
