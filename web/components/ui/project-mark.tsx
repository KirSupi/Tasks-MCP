import { Terminal } from 'lucide-react';

export function ProjectMark({ alternate = false }: { alternate?: boolean }) {
  return <span className="project-mark" aria-hidden="true">
    {alternate ? <Terminal /> : <svg viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.45"
      strokeLinecap="round" strokeLinejoin="round">
      <path d="M9.6 5.5c-1.4-.9-2.5-1.1-4-.7a5 5 0 0 0-3.4 5.4c.4 3.7 3.2 5.5 6.8 5.5s6.4-1.8 6.8-5.5a5 5 0 0 0-3.3-5.4c-1.1-.3-2.2-.1-2.9.7Z" />
      <path d="M9.6 5.5C9.6 2.6 11.2 1.5 14 2c-.2 2-1.7 3.3-4.4 3.5ZM5.3 9.2c-.2 1.2.3 2.5 1.3 3.1" />
    </svg>}
  </span>;
}
