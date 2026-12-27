// The admin pages are rendered on the server. This script only sends the changes their forms
// describe to the admin API, then reloads (or moves on), so the server renders the new state.
// It builds no markup and reads nothing from the page's address.
(() => {
  const API = document.body.dataset.api;
  const FLASH_KEY = 'startupapi-admin-flash';

  function showToast(message) {
    const toast = document.getElementById('toast');
    toast.textContent = message;
    toast.classList.add('shown');
    setTimeout(() => toast.classList.remove('shown'), 3000);
  }

  // Shown after the page that follows a change has loaded.
  function leave(message, next) {
    try {
      sessionStorage.setItem(FLASH_KEY, message);
    } catch {
      // Storage is unavailable: the change still happened, only the note is lost.
    }
    if (next) window.location.assign(next);
    else window.location.reload();
  }

  function send(method, path, body) {
    return fetch(API + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  /** The form's named fields as a JSON body; `data-number` fields are sent as numbers. */
  function formBody(form) {
    const body = {};
    let any = false;
    for (const field of form.querySelectorAll('[name]')) {
      if (field.disabled) continue;
      body[field.name] = 'number' in field.dataset ? Number(field.value) : field.value;
      any = true;
    }
    return any ? body : undefined;
  }

  async function submitApiForm(form) {
    if (form.dataset.confirm && !confirm(form.dataset.confirm)) return;
    const res = await send(form.dataset.method, form.dataset.path, formBody(form));
    if (!res.ok) return showToast(form.dataset.failure);
    let next = form.dataset.next;
    if (form.dataset.nextFromId) {
      const { id } = await res.json();
      next = form.dataset.nextFromId + encodeURIComponent(id);
    }
    leave(form.dataset.success, next);
  }

  /** Feature overrides: one request for each box that no longer matches the stored override. */
  async function submitFeaturesForm(form) {
    const changes = [...form.querySelectorAll('input[name="feature"]:not(:disabled)')].filter(
      (box) => box.checked !== (box.dataset.override === '1'),
    );
    const results = await Promise.all(
      changes.map((box) => send(box.checked ? 'PUT' : 'DELETE', `${form.dataset.path}/${encodeURIComponent(box.value)}`)),
    );
    leave(results.every((res) => res.ok) ? form.dataset.success : form.dataset.failure);
  }

  let busy = false;
  document.addEventListener('submit', async (event) => {
    const form = event.target;
    const isApi = form.classList.contains('api-form');
    const isFeatures = form.classList.contains('features-form');
    if (!isApi && !isFeatures) return;
    event.preventDefault();
    if (busy) return;
    busy = true;
    try {
      await (isApi ? submitApiForm(form) : submitFeaturesForm(form));
    } catch {
      showToast(form.dataset.failure);
    } finally {
      busy = false;
    }
  });

  document.addEventListener('click', (event) => {
    const opener = event.target.closest('[data-opens]');
    if (opener) return document.getElementById(opener.dataset.opens).showModal();
    const closer = event.target.closest('[data-closes]');
    if (closer) return document.getElementById(closer.dataset.closes).close();
    // A click on the backdrop closes the dialog.
    if (event.target instanceof HTMLDialogElement) {
      const rect = event.target.getBoundingClientRect();
      const inside = rect.top <= event.clientY && event.clientY <= rect.bottom && rect.left <= event.clientX && event.clientX <= rect.right;
      if (!inside) event.target.close();
    }
  });

  // Dates are sent in UTC; show them in the admin's own time zone.
  for (const time of document.querySelectorAll('time[datetime]')) {
    const when = new Date(time.dateTime);
    if (Number.isNaN(when.getTime())) continue;
    time.textContent = time.dataset.format === 'datetime' ? when.toLocaleString() : when.toLocaleDateString();
  }

  let flash = null;
  try {
    flash = sessionStorage.getItem(FLASH_KEY);
    sessionStorage.removeItem(FLASH_KEY);
  } catch {
    // No storage, no note.
  }
  if (flash) showToast(flash);
})();
