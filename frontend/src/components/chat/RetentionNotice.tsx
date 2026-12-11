import React from 'react';

/** Shown in conversations that contain attachments (spec FR-009). */
export const RetentionNotice: React.FC = () => (
  <p
    role="note"
    className="mb-3 rounded-lg border border-line bg-surface-1 px-3 py-2 text-xs text-ink-2"
  >
    Photos and files in this chat are temporary. They are removed when you close this tab or
    after 10 days.
  </p>
);
