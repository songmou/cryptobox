// The file browser owns navigation. This module owns selections, dialogs and transfer tasks.
window.drive = (() => {
  const dialog = $("#driveDialog");
  const body = $("#driveBody");
  const selection = new Map();
  const jobs = new Map();
  let selecting = false, view = "", generation = 0, session = 0;
  let partSize = 4 * 1024 * 1024;

  function el(tag, text = "", cls = "") {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = cls;
    return node;
  }

  function message(error) {
    const text = error.message || String(error);
    if (!dialog.open) return toast(text);
    $("#driveError").textContent = text;
    $("#driveError").classList.remove("hidden");
  }

  function button(label, handler, cls = "secondary") {
    const node = el("button", label, cls);
    node.type = "button";
    node.addEventListener("click", async event => {
      event.stopPropagation();
      node.disabled = true;
      try { await handler(); }
      catch (err) { message(err); }
      finally { node.disabled = false; }
    });
    return node;
  }

  function show(title, type = "") {
    generation++;
    view = type;
    $("#driveTitle").textContent = title;
    $("#driveError").classList.add("hidden");
    body.replaceChildren();
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    return generation;
  }

  function close() {
    generation++;
    dialog.close();
    view = "";
    body.replaceChildren();
    $("#driveTitle").textContent = "";
    $("#driveError").textContent = "";
  }

  $("#driveClose").onclick = close;
  dialog.oncancel = e => { e.preventDefault(); close(); };

  function selectionBar() {
    $("#uploadButton").hidden = $("#newFolder").hidden = selecting;
    $("#selectFiles").textContent = selecting ? "取消" : "多选";
    $("#allFiles").classList.toggle("hidden", !selecting);
    $("#batchActions").classList.toggle("hidden", !selecting);
    $("#batchActions").disabled = !selection.size;
    $("#batchActions").textContent = "操作 (" + selection.size + ")";
    document.body.classList.toggle("selecting", selecting);
    for (const box of document.querySelectorAll("[data-select]")) {
      box.checked = selection.has(box.dataset.select);
      box.parentElement.classList.toggle("picked", box.checked);
    }
  }

  function clearSelection() {
    selection.clear();
    selecting = false;
    selectionBar();
  }

  function open(entry) {
    if (!selecting) return openDirectoryEntry(entry);
    if (selection.has(entry.id)) selection.delete(entry.id);
    else selection.set(entry.id, entry);
    selectionBar();
  }

  function decorate(node, entry) {
    const box = el("input", "", "file-check");
    box.type = "checkbox";
    box.setAttribute("aria-label", "选择 " + entry.name);
    box.dataset.select = entry.id;
    box.checked = selection.has(entry.id);
    node.classList.toggle("picked", box.checked);
    box.onclick = event => { event.stopPropagation(); open(entry); };
    const menu = button("•••", () => actions([entry]), "item-actions");
    menu.setAttribute("aria-label", entry.name + " 的操作");
    node.append(box, menu);
    const name = node.querySelector(".directory-entry-name");
    if (name) {
      const line = el("span", "", "file-caption");
      name.replaceWith(line);
      const detail = entry.kind === "file"
        ? [formatBytes(entry.size), entry.encrypted ? "已加密" : "未加密"] : ["文件夹"];
      line.append(name, el("small", [...detail, formatModified(entry.modified)].join(" · ")));
    }
  }

  $("#selectFiles").onclick = () => {
    if (selecting) return clearSelection();
    selecting = true;
    selectionBar();
  };
  $("#allFiles").onclick = () => {
    for (const entry of state.directoryEntries) selection.set(entry.id, entry);
    selectionBar();
  };
  $("#batchActions").onclick = () => actions([...selection.values()]);

  function ask(title, fields, submit, handler) {
    show(title);
    const form = el("form", "", "stack");
    const inputs = fields.map(([label, value, type]) => {
      const field = el("label", label);
      const input = el("input");
      input.type = type || "text";
      input.autocomplete = type === "password" ? "new-password" : "off";
      input.required = true;
      input.value = value;
      field.append(input);
      form.append(field);
      return input;
    });
    const save = el("button", submit, "primary");
    save.type = "submit";
    form.append(save);
    form.onsubmit = async event => {
      event.preventDefault();
      save.disabled = true;
      try { await handler(...inputs.map(i => i.value)); }
      catch (err) { message(err); }
      finally { save.disabled = false; }
    };
    body.append(form);
    inputs[0].focus();
    inputs[0].select();
  }

  function password() {
    ask("修改保险箱密码", [["新密码", "", "password"], ["再次输入", "", "password"]], "确认修改",
      async (first, second) => {
        if (first !== second) throw Error("两次输入的密码不一致");
        await api("/api/password", { method: "POST", body: { new_password: first, confirmation: second } });
        close();
        toast("密码已修改");
      });
  }

  async function chooseFolder(title, handler, id = "") {
    const current = show(title);
    const path = el("p", "正在读取文件夹…");
    const list = el("div", "", "folder-choices");
    const save = button("选择此文件夹", () => handler(id), "primary");
    save.disabled = true;
    body.append(path, list, save);
    async function load(offset) {
      const data = await api("/api/tree?directories_only=true&limit=100&path_id=" + encodeURIComponent(id) + "&offset=" + offset);
      if (current !== generation) return;
      if (!offset) {
        path.textContent = data.breadcrumbs.map(item => item.name).join(" / ");
        if (id) list.append(button("↑ 返回上一级", () => chooseFolder(title, handler, data.breadcrumbs.at(-2).id)));
        save.disabled = false;
      }
      for (const entry of data.entries) {
        list.append(button(entry.name + "   ›", () => chooseFolder(title, handler, entry.id)));
      }
      if (data.has_more) {
        const more = button("加载更多", async () => { await load(data.next_offset); more.remove(); });
        list.append(more);
      }
    }
    await load(0);
  }

  async function change(action, files, target = state.selectedDirectory, name = "") {
    if (action === "trash" && !confirm("将 " + files.length + " 项移入回收站？")) return;
    const items = files.map(({ id, revision }) => ({ id, revision }));
    const current = session;
    const response = await api("/api/files", { method: "POST", body: { action, items, name, target } });
    if (current !== session) return;
    clearSelection();
    await refreshTreePreservingExpansion();
    if (current !== session) return;
    const failures = response.results.filter(r => r.status === "error");
    const done = response.results.filter(r => r.status === "ok");
    if (!failures.length && response.results.length === 1) {
      close();
      return toast((action === "trash" ? "已移入回收站 · " : "已完成 · ") + done[0].name);
    }
    show("操作结果");
    for (const item of response.results) {
      const original = files.find(f => f.id === item.source)?.name || name;
      const detail = item.status === "error" ? item.error : item.status === "skipped" ? "已跳过" : "已完成 · " + item.name;
      body.append(el("p", original + " — " + detail));
    }
    if (failures.length) {
      body.append(button("仅重试失败项", () => change(action, files.filter(f => failures.some(r => r.source === f.id)), target, name)));
    }
  }

  function actions(files) {
    const one = files.length === 1 ? files[0] : null;
    show(one ? one.name : "已选 " + files.length + " 项");
    const grid = el("div", "", "drive-options");
    if (one) grid.append(button("重命名", () =>
      ask("重命名", [["名称", one.name]], "保存", name => change("rename", files, "", name))));
    grid.append(
      button("复制到", () => chooseFolder("复制到", id => change("copy", files, id))),
      button("移动到", () => chooseFolder("移动到", id => change("move", files, id))),
      button("下载", async () => {
        if (one?.kind === "file") window.location.href = "/api/download/" + encodeURIComponent(one.id);
        else {
          const ticket = await api("/api/export-ticket", { method: "POST", body: { ids: files.map(f => f.id) } });
          window.location.href = ticket.url;
        }
        close();
      }),
      button("移入回收站", () => change("trash", files), "secondary danger-text")
    );
    body.append(grid);
  }

  $("#newFolder").onclick = () => ask("新建文件夹", [["文件夹名称", ""]], "创建",
    name => change("mkdir", [], state.selectedDirectory, name));

  async function trash() {
    const current = show("回收站", "trash");
    const { entries, days, errors } = await api("/api/trash");
    if (current !== generation) return;
    const total = list => formatBytes(list.reduce((sum, item) => sum + item.size, 0));
    async function update(action, selected, target, period) {
      if (action === "purge" && !confirm("彻底删除 " + selected.length + " 项（" + total(selected) + "）？此操作不可撤销。")) return;
      const data = await api("/api/trash", { method: "POST", body: {
        action, ids: selected.map(i => i.id), target, days: period
      } });
      const failures = data.results?.filter(i => i.error) || [];
      if (action === "restore") await refreshTreePreservingExpansion();
      if (!state.status?.unlocked) return;
      await trash();
      if (failures.length) message(Error(failures.map(i => i.error).join(" · ") + "。原目录不存在时请选择「恢复到」。"));
    }
    const policy = el("label", "自动清理");
    const select = el("select");
    for (const d of [0, 7, 30, 90]) select.add(new Option(d ? d + " 天后" : "永久保留", d, false, d === days));
    select.onchange = async () => {
      const period = Number(select.value);
      const due = entries.filter(i => period && Date.now() / 1000 - i.deleted >= period * 86400);
      if (period && (!days || period < days) &&
          !confirm("从移入回收站时开始计算。已有 " + due.length + " 项（" + total(due) + "）将立即彻底删除，确认启用？")) {
        select.value = days;
        return;
      }
      try { await update("policy", [], null, period); }
      catch (err) { select.value = days; message(err); }
    };
    policy.append(select);
    const summary = el("div", "", "trash-tools");
    summary.append(policy, el("small", entries.length + " 项 · " + total(entries)));
    if (entries.length) summary.append(button("清空", () => update("purge", entries), "secondary danger-text"));
    body.append(summary);
    for (const error of errors) body.append(el("p", error, "error"));
    if (!entries.length) body.append(el("p", "回收站为空"));
    for (const item of entries) {
      const row = el("article");
      row.append(el("b", item.name), el("small", item.path),
        el("small", formatModified(item.deleted) + " · " + formatBytes(item.size)),
        button("恢复", () => update("restore", [item])),
        button("恢复到", () => chooseFolder("恢复到", id => update("restore", [item], id))),
        button("彻底删除", () => update("purge", [item]), "secondary danger-text"));
      body.append(row);
    }
  }
  $("#trashButton").onclick = () => trash().catch(message);

  async function sha256(bytes) {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
  }

  async function fingerprint(file, signal) {
    const hashes = [];
    for (let n = 0; n < file.size; n += partSize) {
      signal.throwIfAborted();
      hashes.push(await sha256(await file.slice(n, n + partSize).arrayBuffer()));
    }
    return sha256(new TextEncoder().encode(hashes.join("")));
  }

  function transfers() {
    const pending = [...jobs.values()].filter(job => !job.result);
    $("#transferButton").textContent = pending.length ? "传输 " + pending.length : "传输";
    if (view !== "uploads" || !dialog.open) return;
    body.replaceChildren();
    if (!jobs.size) body.append(el("p", "暂无上传任务"));
    for (const job of jobs.values()) {
      const row = el("article");
      if (job.error) {
        row.append(el("b", "任务 " + job.id), el("small", job.error));
        body.append(row);
        continue;
      }
      const progress = el("progress");
      progress.max = job.size || 1;
      progress.value = job.result ? progress.max : job.offset;
      row.append(el("b", job.result?.name || job.name), progress,
        el("small", job.label + " · " + formatBytes(job.offset) + " / " + formatBytes(job.size)));
      if (job.result) {
        row.append(button("移除记录", () => { jobs.delete(job.id); transfers(); }));
      } else {
        if (job.controller || job.queued) {
          row.append(button("暂停", () => pause(job)));
        } else if (!job.file && job.offset < job.size) {
          const pick = el("input");
          pick.type = "file";
          pick.hidden = true;
          pick.onchange = () => {
            if (pick.files[0]) {
              job.file = pick.files[0];
              start(job);
            }
          };
          row.append(pick, button("重新选择原文件", () => pick.click()));
        } else {
          row.append(button(job.failed ? "重试" : "继续", () => start(job)));
        }
        row.append(button("取消任务", async () => {
          if (!confirm("取消上传并清理未完成的内容？")) return;
          pause(job);
          await api("/api/uploads/" + job.id, { method: "DELETE" });
          jobs.delete(job.id);
          transfers();
        }));
      }
      body.append(row);
    }
  }

  function pause(job) {
    job.label = "已暂停";
    job.controller?.abort();
    job.controller = null;
    job.queued = false;
    job.offline = false;
    transfers();
  }

  let worker = null;
  function pump() {
    if (worker || !state.status?.unlocked) return;
    const job = [...jobs.values()].find(item => item.queued);
    if (!job) return;
    worker = job;
    job.queued = false;
    start(job).finally(() => { worker = null; pump(); });
  }

  async function start(job) {
    if (job.controller || job.result || !state.status?.unlocked) return;
    job.queued = false;
    job.controller = new AbortController();
    const { signal } = job.controller;
    try {
      job.offline = false;
      job.failed = false;
      job.label = "核对文件";
      transfers();
      const { file, id, target, name, size } = job;
      if (file && !job.checked) {
        const signature = await fingerprint(file, signal);
        if (size !== file.size || (job.fingerprint && signature !== job.fingerprint)) {
          job.file = null;
          throw Error("与原文件不符，请重新选择");
        }
        job.fingerprint = signature;
        job.checked = true;
      }
      signal.throwIfAborted();
      const info = await api("/api/uploads", { method: "POST", signal,
        body: { id, target, name, size, fingerprint: job.fingerprint } });
      signal.throwIfAborted();
      job.offset = info.offset;
      const base = "/api/uploads/" + id;
      while (job.offset < size) {
        job.label = "上传中 · " + Math.floor(job.offset * 100 / size) + "%";
        transfers();
        const part = file.slice(job.offset, job.offset + info.part_size);
        const accepted = await api(base + "?offset=" + job.offset, { method: "PUT", body: part, signal });
        signal.throwIfAborted();
        job.offset = accepted.offset;
      }
      job.label = "正在校验";
      transfers();
      const done = info.result ? info : await api(base + "/finish", { method: "POST", signal });
      signal.throwIfAborted();
      job.result = done.result;
      job.label = "已完成";
      job.file = null;
      if (state.viewMode === "directory") await refreshTreePreservingExpansion();
      else state.directoryDirty = true;
    } catch (err) {
      if (!signal.aborted) {
        job.failed = true;
        job.label = err.message;
        job.offline = !navigator.onLine;
      }
    } finally {
      if (job.controller?.signal === signal) job.controller = null;
      transfers();
    }
  }

  async function syncJobs() {
    const current = session;
    const result = await api("/api/uploads");
    if (session !== current || !state.status?.unlocked) return;
    partSize = result.part_size;
    for (const task of result.tasks) {
      if (!jobs.has(task.id)) jobs.set(task.id, { ...task, label: "等待继续" });
    }
    transfers();
  }

  $("#transferButton").onclick = () => {
    show("传输任务", "uploads");
    transfers();
    syncJobs().catch(message);
  };
  $("#uploadButton").onclick = () => $("#uploadFiles").click();
  $("#uploadFiles").onchange = e => {
    if (!crypto.subtle) return toast("请使用 HTTPS 或本机地址上传");
    for (const file of e.target.files) {
      const id = crypto.randomUUID().replaceAll("-", "");
      jobs.set(id, { id, file, name: file.name, size: file.size, offset: 0, queued: true,
        target: state.selectedDirectory, label: "排队中" });
    }
    e.target.value = "";
    show("传输任务", "uploads");
    transfers();
    pump();
  };
  window.addEventListener("online", () => {
    for (const job of jobs.values()) {
      if (job.offline) { job.offline = false; job.queued = true; }
    }
    pump();
  });
  function reset() {
    session++;
    clearSelection();
    close();
    for (const job of jobs.values()) job.controller?.abort();
    jobs.clear();
    transfers();
  }
  return { decorate, open, reset, clearSelection, password, syncJobs };
})();

// Place navigation in the preview toolbar on phones so it never covers a document.
function positionPreviewButtons() {
  const previous = $("#previewPreviousButton"), next = $("#previewNextButton");
  if (MOBILE_LAYOUT.matches) {
    $("#previewFullscreenButton").before(previous, next);
  } else {
    $("#preview").before(previous);
    $("#preview").after(next);
  }
}
MOBILE_LAYOUT.addEventListener("change", positionPreviewButtons);
positionPreviewButtons();
