import React from 'react';
import { STATUS_LABEL, STATUS_TONE, Status } from './status';

export const StatusPill: React.FC<{ status: Status; title?: string }> = ({ status, title }) => (
  <span
    title={title}
    className={`inline-flex rounded-full border px-2.5 py-0.5 text-xs font-semibold ${STATUS_TONE[status]}`}
  >
    {STATUS_LABEL[status]}
  </span>
);
