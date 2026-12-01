import { AlertTriangle, KeyRound, X } from 'lucide-react';

export default function ErrorBanner({ error, onDismiss }) {
  if (!error) return null;

  const isAuth = Boolean(error.isAuthError);

  return (
    <div className={`alert-banner ${isAuth ? 'alert-auth' : 'alert-error'}`} role="alert">
      <div className="alert-icon">
        {isAuth ? <KeyRound size={16} /> : <AlertTriangle size={16} />}
      </div>
      <div className="alert-body">
        <div className="alert-title">
          {isAuth ? 'Sesi Stockbit Kedaluwarsa (401)' : 'Terjadi Kesalahan'}
        </div>
        <div className="alert-message">{error.message}</div>
      </div>
      {onDismiss && (
        <button
          type="button"
          className="alert-close"
          onClick={onDismiss}
          aria-label="Tutup pesan error"
        >
          <X size={14} />
        </button>
      )}
    </div>
  );
}
