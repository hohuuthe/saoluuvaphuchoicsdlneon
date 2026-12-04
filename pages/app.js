(() => {
  const $ = (id) => document.getElementById(id);
  const state = { connected: false, timer: null, running: false };
  const apiUrl = () => $('apiUrl').value.trim().replace(/\/+$/, '');
  const apiFetch = async (path, options = {}) => {
    if (!apiUrl()) throw new Error('Nhập địa chỉ API trước.');
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${$('apiToken').value}`);
    if (options.json !== undefined) {
      headers.set('Content-Type', 'application/json');
      options.body = JSON.stringify(options.json);
      delete options.json;
    }
    const response = await fetch(`${apiUrl()}${path}`, { ...options, headers });
    if (!response.ok) {
      let message = `${response.status} ${response.statusText}`;
      try { message = (await response.json()).error || message; } catch {}
      throw new Error(message);
    }
    return response;
  };
  const setConnection = (text, cls = '') => {
    $('connectionState').textContent = text;
    $('connectionState').className = `inline-state ${cls}`;
  };
  const setBusy = (busy) => {
    state.running = busy;
    $('backupBtn').disabled = busy || !state.connected || !$('backupUrl').value.trim();
    $('restoreBtn').disabled = busy || !state.connected || !$('backupFile').files.length || !$('restoreUrl').value.trim();
    $('connectBtn').disabled = busy;
  };
  const progress = (pct, label) => {
    $('progressBar').style.width = `${Math.max(0, Math.min(100, pct || 0))}%`;
    $('progressPct').textContent = `${Math.round(pct || 0)}%`;
    $('progressLabel').textContent = label || 'Đang xử lý';
  };
  const showActivity = (title, message) => {
    $('activity').classList.remove('hidden');
    $('activityTitle').textContent = title;
    $('activityMessage').textContent = message;
    $('jobLog').textContent = '';
    $('jobError').classList.add('hidden');
    $('artifact').classList.add('hidden');
    $('jobBadge').className = 'job-badge';
    $('jobBadge').textContent = 'ĐANG CHẠY';
    progress(0, 'Đang khởi tạo');
    $('activity').scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  const startPolling = async (jobId, action) => {
    clearInterval(state.timer);
    let settled = false;
    const poll = async () => {
      try {
        const job = await (await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}`)).json();
        $('activityMessage').textContent = job.message || 'Đang xử lý…';
        progress(job.progress, job.stage || 'Đang xử lý');
        $('jobLog').textContent = (job.logs || []).join('\n');
        if (job.status === 'completed') {
          settled = true; clearInterval(state.timer); setBusy(false);
          $('jobBadge').className = 'job-badge done'; $('jobBadge').textContent = 'HOÀN TẤT';
          progress(100, 'Đã hoàn tất');
          $('artifact').classList.remove('hidden');
          $('artifactTitle').textContent = action === 'backup' ? 'File backup đã sẵn sàng' : 'Phục hồi hoàn tất';
          const result = job.result || {};
          $('artifactMeta').textContent = result.filename ? `${result.filename} · ${formatBytes(result.bytes)} · SHA-256 ${result.sha256}` : `Database: ${result.database || 'đã kiểm tra'} · ${formatBytes(result.bytes || 0)}`;
          $('artifactActions').replaceChildren();
          if (action === 'backup') {
            const ticket = await (await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}/ticket`, { method: 'POST', json: { artifact: 'backup' } })).json();
            addDownload('Tải backup', ticket.ticket, result.filename || 'database.dump');
          }
          if (action === 'restore') {
            const ticket = await (await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}/ticket`, { method: 'POST', json: { artifact: 'safety' } })).json();
            addDownload('Tải backup an toàn', ticket.ticket, 'pre-restore-safety.dump');
          }
          if (action === 'restore') {
            const note = document.createElement('span'); note.className = 'field-hint'; note.textContent = `Đã kiểm tra database đích: ${JSON.stringify(result.inventory || {})}`; $('artifactActions').append(note);
          }
        } else if (job.status === 'failed') {
          settled = true; clearInterval(state.timer); setBusy(false);
          $('jobBadge').className = 'job-badge failed'; $('jobBadge').textContent = 'THẤT BẠI';
          $('jobError').textContent = job.error || 'Tác vụ thất bại. Xem log chi tiết.'; $('jobError').classList.remove('hidden');
          if (action === 'restore') {
            try {
              const ticket = await (await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}/ticket`, { method: 'POST', json: { artifact: 'safety' } })).json();
              $('artifact').classList.remove('hidden'); $('artifactTitle').textContent = 'Backup an toàn của database đích'; $('artifactMeta').textContent = 'Được tạo trước khi phục hồi'; $('artifactActions').replaceChildren();
              addDownload('Tải backup an toàn', ticket.ticket, 'pre-restore-safety.dump');
            } catch {}
          }
        }
      } catch (error) {
        $('activityMessage').textContent = `Mất kết nối tạm thời: ${error.message}. Sẽ thử lại.`;
      }
    };
    await poll();
    state.timer = setInterval(() => { if (!settled) void poll(); }, 1200);
  };
  const addDownload = (label, ticket, filename) => {
    const link = document.createElement('a');
    link.href = `${apiUrl()}/api/download/${encodeURIComponent(ticket)}`;
    link.textContent = label; link.className = 'download-link'; link.download = filename;
    $('artifactActions').append(link);
  };
  const formatBytes = (n) => {
    if (!n) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB']; let v = n, i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(i ? 1 : 0)} ${units[i]}`;
  };
  const databaseName = (connectionString) => {
    try { return decodeURIComponent(new URL(connectionString).pathname.replace(/^\//, '')); }
    catch { return ''; }
  };
  $('showToken').addEventListener('click', () => { const input = $('apiToken'); input.type = input.type === 'password' ? 'text' : 'password'; });
  $('connectBtn').addEventListener('click', async () => {
    try {
      if (!$('apiToken').value.trim()) throw new Error('Nhập API token.');
      setConnection('Đang kiểm tra…');
      const health = await (await apiFetch('/api/health')).json();
      state.connected = health.ok === true;
      setConnection(state.connected ? `Đã kết nối · tối đa ${formatBytes(health.maxUploadBytes)} mỗi database` : 'API chưa sẵn sàng', state.connected ? 'good' : 'bad');
      setBusy(false);
    } catch (error) { state.connected = false; setConnection(error.message, 'bad'); setBusy(false); }
  });
  ['backupUrl', 'restoreUrl', 'backupFile'].forEach((id) => $(id).addEventListener('input', () => setBusy(false)));
  $('backupFile').addEventListener('change', () => setBusy(false));
  $('replaceObjects').addEventListener('change', () => {
    $('confirmWrap').classList.toggle('hidden', !$('replaceObjects').checked);
    $('confirmDb').value = '';
  });
  $('backupBtn').addEventListener('click', async () => {
    const url = $('backupUrl').value.trim();
    if (!url.startsWith('postgres://') && !url.startsWith('postgresql://')) return alert('Nhập connection string PostgreSQL hợp lệ.');
    setBusy(true); showActivity('Đang tạo bản sao lưu', 'Kết nối nguồn và tạo archive PostgreSQL…');
    try {
      const response = await apiFetch('/api/jobs/backup', { method: 'POST', json: { connectionString: url } });
      await startPolling((await response.json()).id, 'backup');
    } catch (error) { setBusy(false); $('jobBadge').className = 'job-badge failed'; $('jobBadge').textContent = 'THẤT BẠI'; $('jobError').textContent = error.message; $('jobError').classList.remove('hidden'); }
  });
  $('restoreBtn').addEventListener('click', async () => {
    const file = $('backupFile').files[0], url = $('restoreUrl').value.trim(), replace = $('replaceObjects').checked;
    if (!file || !url.startsWith('postgres')) return alert('Chọn file backup và nhập connection string đích.');
    const db = databaseName(url);
    if (replace && $('confirmDb').value.trim() !== db) return alert(`Gõ chính xác tên database “${db}” để xác nhận.`);
    if (!confirm(`Phục hồi ${file.name} (${formatBytes(file.size)}) vào database “${db}”${replace ? ', thay thế các đối tượng trùng tên' : ''}?`)) return;
    setBusy(true); showActivity('Đang nạp bản sao lưu', 'Tải file theo từng phần và kiểm tra tính toàn vẹn…');
    try {
      const init = await (await apiFetch('/api/uploads', { method: 'POST', json: { filename: file.name, size: file.size, connectionString: url, replace } })).json();
      const chunkSize = init.chunkSize;
      for (let part = 0; part < init.parts; part++) {
        const start = part * chunkSize, end = Math.min(file.size, start + chunkSize);
        const chunk = file.slice(start, end);
        await apiFetch(`/api/uploads/${encodeURIComponent(init.uploadId)}/${part}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: chunk });
        progress(5 + 45 * (end / file.size), `Đang tải file · phần ${part + 1}/${init.parts}`);
      }
      const complete = await (await apiFetch(`/api/uploads/${encodeURIComponent(init.uploadId)}/complete`, { method: 'POST' })).json();
      await startPolling(complete.id, 'restore');
    } catch (error) { setBusy(false); $('jobBadge').className = 'job-badge failed'; $('jobBadge').textContent = 'THẤT BẠI'; $('jobError').textContent = error.message; $('jobError').classList.remove('hidden'); }
  });
})();
