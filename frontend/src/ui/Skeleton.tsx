import React from 'react';

export const Skeleton: React.FC<{ className?: string }> = ({ className = 'h-8' }) => (
  <div aria-hidden="true" className={`animate-pulse rounded-md bg-slate-800/60 ${className}`} />
);
