import { useState } from 'react';

const key = (operatorId: string) => `print-pantry:workspace-mount:${operatorId}`;

function valid(path: string) {
  return path.length <= 1024 && path.startsWith('/') && !/[\\\p{Cc}]/u.test(path) &&
    path.slice(1).split('/').every(part => part && part !== '.' && part !== '..');
}

export function readWorkspaceMount(operatorId: string) {
  try {
    const path = localStorage.getItem(key(operatorId)) ?? '';
    if (!path || valid(path)) return { path, error: '' };
    return { path: '', error: 'Invalid workspace path. Update it in Settings → Library.' };
  } catch {
    return { path: '', error: 'Browser storage is unavailable. Using the server’s default path.' };
  }
}

export function WorkspaceMountSettings({ operatorId }: { operatorId: string }) {
  const [saved, setSaved] = useState(() => readWorkspaceMount(operatorId));
  const [value, setValue] = useState(saved.path);
  const [message, setMessage] = useState('');
  function save() {
    const path = value.trim().replace(/\/+$/, '');
    if (value.trim() && !valid(path)) {
      setSaved({ ...saved, error: 'Enter an absolute mount path like /Volumes/3Dprints, without . or .. segments.' });
      return;
    }
    try {
      if (path) localStorage.setItem(key(operatorId), path);
      else localStorage.removeItem(key(operatorId));
      setValue(path);
      setSaved({ path, error: '' });
      setMessage(path ? 'Workspace path saved.' : 'Using the server default.');
    } catch {
      setSaved({ ...saved, error: 'Could not save the path. Allow storage in this browser and retry.' });
    }
  }
  return <section className="legacy-management-entry workspace-mount" id="workspace-mount">
    <div><h3>Workspace path</h3>
      <p className="quiet">Where you mount the working share. Only affects copied paths for your account in this browser.</p>
      <form className="settings-actions" onSubmit={event => { event.preventDefault(); save(); }}>
        <input aria-label="Workspace mount path" placeholder="/Volumes/3Dprints" maxLength={1024} value={value}
          onChange={event => { setValue(event.target.value); setMessage(''); setSaved({ ...saved, error: '' }); }} />
        <button className="button button-outline" disabled={value === saved.path}>Save path</button>
      </form>
      <small>Leave blank to use the server default.</small>
      {saved.error && <p role="alert">{saved.error}</p>}
      {message && <p role="status">{message}</p>}
    </div>
  </section>;
}
