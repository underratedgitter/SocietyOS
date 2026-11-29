import Link from 'next/link';

export function LegalFooter({ compact = false }: { compact?: boolean }) {
  return (
    <footer
      aria-label="Legal and privacy links"
      style={{
        marginTop: compact ? 18 : 28,
        paddingTop: 14,
        borderTop: '1px solid var(--line)',
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        fontSize: 12,
        color: 'var(--ink-soft)',
      }}
    >
      <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
        <Link href="/privacy" style={{ color: 'var(--primary)', fontWeight: 600, textDecoration: 'none' }}>
          Privacy
        </Link>
        <Link href="/terms" style={{ color: 'var(--primary)', fontWeight: 600, textDecoration: 'none' }}>
          Terms
        </Link>
      </div>
      <span className="tiny muted">Draft — requires legal review before publication</span>
    </footer>
  );
}
