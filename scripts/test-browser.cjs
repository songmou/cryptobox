// Run against a disposable vault. Never accepts a user-supplied vault or server URL.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const net = require("node:net");

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "cryptobox-browser-"));
  const root = path.join(temp, "vault");
  const project = path.resolve(__dirname, "..");
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(root, "分页"));
  for (let i = 0; i < 110; i++) fs.mkdirSync(path.join(root, "分页", "子目录-" + i));
  fs.writeFileSync(path.join(root, "旅行.txt"), "你好");
  fs.writeFileSync(path.join(root, "文档.txt"), "Hello");
  fs.writeFileSync(path.join(root, "照片.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2TkAAAAASUVORK5CYII=", "base64"));
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, "127.0.0.1", resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const args = ["--root", root, "--port", String(port), "--no-open"];
  const cmd = process.env.CRYPTOBOX_EXE || path.join(project, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  const server = spawn(cmd, process.env.CRYPTOBOX_EXE ? args : ["-u", "-m", "cryptobox.main", ...args], {
    cwd: project, env: { ...process.env, HOME: temp, LOCALAPPDATA: temp, XDG_CONFIG_HOME: temp,
      XDG_STATE_HOME: temp, PYTHONPATH: path.join(project, "src") }, stdio: ["ignore", "pipe", "pipe"]
  });
  let browser, page, log = "";
  const errors = [];
  try {
    const url = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error("启动超时")), 30000);
      server.on("error", reject);
      server.on("exit", () => { clearTimeout(timeout); reject(Error("程序已退出")); });
      for (const pipe of [server.stdout, server.stderr]) pipe.on("data", buf => {
        log += buf;
        const match = log.match(/initialization URL: (http[^\s]+)\s/);
        if (match && log.includes("Uvicorn running")) { clearTimeout(timeout); resolve(match[1]); }
      });
    });
    browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH});
    page = await browser.newPage({viewport:{width:390,height:844}, hasTouch:true, isMobile:true});
    page.on("pageerror", e => errors.push(String(e)));
    page.on("dialog", d => d.accept());
    page.on("console", m => { if (m.type() === "error") console.warn(m.text()); });
    page.setDefaultTimeout(7000);
    const by = selector => page.locator(selector);
    const tap = selector => by(selector).tap();
    const action = label => page.getByRole("button", { name:label, exact:true }).tap();
    await page.goto(url);
    await page.waitForFunction(() => document.querySelector("#verifiedRoot").textContent.includes("vault"));
    await by("#initPassword").fill("browser-test");
    await by("#initConfirmation").fill("browser-test");
    await tap("#initForm [type=submit]");
    await by(".directory-list-row").first().waitFor();
    await by("#vaultState.ready").waitFor({state:"attached"});
    for (const [width,height] of [[320,640],[375,812],[390,844],[430,932],[844,390],[1280,800]]) {
      await page.setViewportSize({width,height});
      await page.waitForFunction(() => {
        const list = document.querySelector("#preview");
        return list.scrollWidth <= list.clientWidth + 1 && list.clientHeight > 40;
      });
      if (process.env.SHOTS) await page.screenshot({path:path.join(process.env.SHOTS, "drive-"+width+".png")});
    }
    // Real mouse and keyboard interactions at desktop width.
    const menu = name => page.getByRole("button", {name:name+" 的操作",exact:true}).click();
    const click = name => page.getByRole("button",{name,exact:true}).click();
    await menu("文档.txt");
    await click("重命名");
    await by("#driveBody input").fill("记录.txt");
    await by("#driveBody input").press("Enter");
    await by("#driveDialog").waitFor({state:"hidden"});
    await menu("记录.txt");
    await click("复制到");
    await click("选择此文件夹");
    await by("#driveDialog").waitFor({state:"hidden"});
    await menu("记录 (1).txt");
    await click("移动到");
    await by("#driveBody .folder-choices button").filter({hasText:"分页"}).click();
    await click("选择此文件夹");
    await by("#driveDialog").waitFor({state:"hidden"});
    await page.getByText("记录 (1).txt", {exact:true}).waitFor({state:"hidden"});
    await by("#directorySortField").selectOption("modified");
    await by("#directorySortDirection").selectOption("desc");
    await page.reload();
    await by(".directory-list-row").first().waitFor();
    assert.equal(await by("#directorySortField").inputValue(), "modified");
    assert.equal(await by("#directorySortDirection").inputValue(), "desc");
    await page.setViewportSize({width:390,height:844});
    await tap("#newFolder");
    await by("#driveBody input").fill("资料");
    await action("创建");
    await by(".directory-entry-name").filter({hasText:"资料"}).waitFor();
    await by("#uploadFiles").setInputFiles({name:"旅行.txt",mimeType:"text/plain",buffer:Buffer.from("again")});
    await by("#driveBody").getByText("旅行 (1).txt", {exact:true}).waitFor();
    await tap("#driveClose");
    await by("#directorySearchInput").fill("旅行");
    await page.waitForFunction(() => document.querySelectorAll(".directory-list-row").length === 2);
    await by(".directory-entry-name").first().tap();
    await by("#previewCloseButton").waitFor();
    await tap("#previewNextButton");
    assert.match(await by("#previewTitle").innerText(), /旅行/);
    await page.goBack();
    await by(".directory-list-row").first().waitFor();
    assert.equal(await by("#directorySearchInput").inputValue(), "旅行");
    await tap("#selectFiles");
    await tap("#allFiles");
    await tap("#batchActions");
    await action("移入回收站");
    await by("#driveTitle").getByText("操作结果").waitFor();
    await tap("#driveClose");
    await tap("#trashButton");
    await by("#driveBody article").first().waitFor();
    assert.equal(await by("#driveBody article").count(),2);
    await page.getByRole("button",{name:"恢复",exact:true}).first().tap();
    await page.waitForFunction(() => document.querySelectorAll("#driveBody article").length === 1);
    await tap("#driveClose");
    await tap("#directorySearchClear");
    await page.getByText("照片.png",{exact:true}).tap();
    await tap("#previewFullscreenButton");
    await action("退出全屏");
    await tap("#previewCloseButton");
    await by(".directory-list-row").first().waitFor();
    await page.getByText("分页", {exact:true}).last().tap();
    for (const toggle of ["#listViewButton", "#gridViewButton"]) {
      await tap(toggle);
      for (const expected of [50, 100, 111]) {
        await page.waitForFunction(n => document.querySelectorAll("#preview [data-id]").length >= n, expected);
        await by("#preview").evaluate(node => { node.scrollTop = node.scrollHeight; });
      }
      assert.equal(await by("#preview [data-id]").count(),111);
    }
    await tap("#directoryUpButton");
    await tap("#listViewButton");
    await page.getByText("照片.png",{exact:true}).waitFor();
    await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 180;
      canvas.height = 120;
      const ctx = canvas.getContext("2d");
      const recorder = new MediaRecorder(canvas.captureStream(20), {mimeType:"video/webm"});
      const chunks = [];
      recorder.ondataavailable = event => chunks.push(event.data);
      const done = new Promise(resolve => { recorder.onstop = resolve; });
      recorder.start();
      for (let i=0; i<15; i++) {
        ctx.fillStyle = i%2 ? "#123" : "#456";
        ctx.fillRect(0,0,180,120);
        await new Promise(resolve => setTimeout(resolve,100));
      }
      recorder.stop();
      await done;
      const input = document.querySelector("#uploadFiles");
      const selection = new DataTransfer();
      selection.items.add(new File(chunks,"test.webm",{type:"video/webm"}));
      input.files = selection.files;
      input.dispatchEvent(new Event("change"));
    });
    await by("#driveBody").getByText("已完成", {exact:false}).first().waitFor();
    await by("#driveBody article").filter({hasText:"test.webm"}).getByText(/已完成/).waitFor();
    await tap("#driveClose");
    await page.getByText("test.webm", {exact:true}).tap();
    await page.waitForFunction(() => document.querySelector("video")?.readyState >= 1);
    await by("video").evaluate(v => { v.loop = true; });
    await by(".video-controls select").selectOption("1.5");
    await tap("[data-play]");
    const rect = await by("video").boundingBox();
    const client = await page.context().newCDPSession(page);
    const point = {x:rect.x+rect.width/2,y:rect.y+rect.height/2};
    await client.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[point]});
    await page.waitForFunction(() => document.querySelector("video")?.playbackRate === 2);
    await client.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    await page.waitForFunction(() => document.querySelector("video")?.playbackRate === 1.5);
    await tap("#previewCloseButton");
    // Abort the second part, reload the page, then reselect the same file.
    await by(".directory-list-row").first().waitFor();
    const inputFile = {name:"large.dat",mimeType:"application/octet-stream",buffer:Buffer.alloc(4194355,42)};
    const offsets = [];
    await page.route("**/api/uploads/*?offset=*", route => {
      const offset = new URL(route.request().url()).searchParams.get("offset");
      offsets.push(offset);
      if (offsets.length === 2) return route.abort("internetdisconnected");
      return route.continue();
    });
    await by("#uploadFiles").setInputFiles(inputFile);
    await page.getByRole("button",{name:"重试",exact:true}).waitFor();
    await page.reload();
    await tap("#transferButton");
    await by("#driveBody input[type=file]").setInputFiles(inputFile);
    await by("#driveBody").getByText(/已完成/).waitFor();
    assert.deepEqual(offsets, ["0","4194304","4194304"]);
    await tap("#driveClose");
    await tap("#settingsButton");
    await tap("#lockButton");
    await by("#unlockPassword").waitFor();
    assert.deepEqual(errors, []);
    console.log("Browser workflow passed");
  } catch (err) {
    console.error(errors);
    if (page) {
      console.error((await page.locator("body").innerText()).slice(-1000));
      if (process.env.SHOTS) await page.screenshot({path:path.join(process.env.SHOTS,"error.png")});
    }
    console.error(log.replace(/token=\S+/g,"token=[redacted]").slice(-1000));
    throw err;
  } finally {
    await browser?.close();
    if (server.exitCode === null && server.signalCode === null) {
      const exit = new Promise(resolve => server.once("exit", resolve));
      server.kill();
      await exit;
    }
    fs.rmSync(temp,{recursive:true,force:true});
  }
}
main().catch(err => {console.error(err);process.exitCode = 1;});
