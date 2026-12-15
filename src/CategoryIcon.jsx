// Category names come from the directory. New ones get a compass until
// they have their own symbol.
function glyph(name) {
  switch (name.trim().toLowerCase()) {
    case 'boxing':
      return <path d="M7 16c-1-1-4-3-4-6V8a2 2 0 0 1 4 0v2.5M7 8V6a4 4 0 0 1 4-4h4a5 5 0 0 1 5 5v3c0 3-2 5-3 6m-10 0h10v5H7zM7 11h4" />
    case 'cycling':
      return <>
        <circle cx="5.5" cy="16" r="3.75" />
        <circle cx="18.5" cy="16" r="3.75" />
        <path d="m5.5 16 3.8-7h7l-4.1 7H5.5Zm6.7 0L8 6H6m1 0h3m8.5 10L15 4h3" />
      </>
    case 'dance':
      return <>
        <circle cx="10" cy="4.5" r="2" />
        <path d="m2 10 5-1 6-1 4-5m-6 5.5 1.5 5L9 21m3.5-7.5 5 2L22 12M4 15q2.5-2 5-2" />
      </>
    case 'general movement':
      return <>
        <circle cx="12" cy="5" r="2.5" />
        <path d="M3 7q9 6 18 0m-9 3v4m-6 7 6-7 6 7" />
      </>
    case 'golf':
      return <>
        <path d="M9 17V2l11 4-11 4m-4 4c-6 2-3 7 5 7 9 0 12-5 3-7" />
        <circle cx="21" cy="13" r="1.5" />
      </>
    case 'indoor rock climbing':
      return <>
        <circle cx="10" cy="5" r="2" />
        <path d="m3 8 4 2 6-2 3-5m-6 6-1 6-5 6m5-6 5-2 1 5h2m4-16-2 7 2 3-2 9" />
      </>
    case 'music':
      return <>
        <ellipse cx="6.5" cy="18" rx="3.5" ry="2.75" />
        <ellipse cx="17" cy="15.5" rx="3.5" ry="2.75" />
        <path d="M10 18V5l10.5-2.5v13M10 9l10.5-2.5" />
      </>
    case 'nordic walking':
      return <>
        <circle cx="13" cy="4" r="2" />
        <path d="m6 12 1-3 5-1 3 3h3m-6-3-2 6-3 7m3-7 5 2 1 5M6 12l-4 9m16-10 3 10" />
      </>
    case 'personal trainer':
      return <path d="M8 6H5v12h3zM5 9H2v6h3m11-9h3v12h-3zm3 3h3v6h-3M8 12h8" />
    case 'pickleball':
      return <>
        <path d="m10 15-6 6-2-2 6-6V9l6-6a2 2 0 0 1 3 0l4 4a2 2 0 0 1 0 3l-6 6h-4l-3-3" />
        <circle cx="4.5" cy="5.5" r="2.5" />
      </>
    case 'ping pong':
      return <>
        <path d="M9 16.5 4.5 21 2 18.5 6.5 14A8 8 0 1 1 9 16.5Zm-3-7 7.5 7.5" />
        <circle cx="20" cy="20" r="2.25" />
      </>
    case 'singing':
      return <>
        <rect x="8" y="2" width="8" height="13" rx="4" />
        <path d="M5 11a7 7 0 0 0 14 0m-7 7v4m-4 0h8M8 7h3m-3 3h3" />
      </>
    case 'support group':
      return <>
        <circle cx="9" cy="8" r="4" />
        <path d="M2 20a7 7 0 0 1 14 0M16 4a4 4 0 0 1 0 8m2 2a7 7 0 0 1 4 6" />
      </>
    case 'yoga':
      return <path d="M12 20C6 20 2 16 2 9c6 0 10 5 10 11Zm0 0c6 0 10-4 10-11-6 0-10 5-10 11ZM7.5 10.5C8 7 10 4 12 2.5c2 1.5 4 4.5 4.5 8" />
    case 'events':
      return <>
        <rect x="3" y="5" width="18" height="16" rx="3" />
        <path d="M7 3v4m10-4v4M3 10h18m-12 5 2 2 4-4" />
      </>
    default:
      return <>
        <circle cx="12" cy="12" r="9.5" />
        <path d="m16.5 7.5-3 6-6 3 3-6z" />
      </>
  }
}

export default function CategoryIcon({ name }) {
  return (
    <svg
      width="30" height="30" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" strokeLinejoin="round"
      aria-hidden="true" focusable="false"
    >
      {glyph(name)}
    </svg>
  )
}
