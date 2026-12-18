import { useId } from 'react';
import './pet.css';

type PetProps = { live?: boolean; thinking?: boolean; paused?: boolean; size?: number };

// Vector layers keep the little shell, visor and moving parts sharp on Retina
// displays. All poses share a silhouette, so the hit target never jumps.
export function Pet({ live, thinking, paused, size = 88 }: PetProps) {
  const id = useId();
  const paint = (key: string) => 'url(#' + id + key + ')';
  return (
    <svg width={size} height={size} viewBox="0 0 120 120" aria-hidden
      className={'companion-pet' + (live ? ' live' : '') + (thinking ? ' thinking' : '') + (paused ? ' paused' : '')}>
      <defs>
        <linearGradient id={id + 'shell'} x1=".3" x2=".65" y2="1">
          <stop stopColor="#fffefa" /><stop offset=".54" stopColor="#fff7e8" />
          <stop offset=".81" stopColor="#e7decc" /><stop offset="1" stopColor="#aea798" />
        </linearGradient>
        <linearGradient id={id + 'ear'} x2=".16" y2="1">
          <stop stopColor="#ffc25a" /><stop offset=".52" stopColor="#fa8637" />
          <stop offset="1" stopColor="#d85524" />
        </linearGradient>
        <linearGradient id={id + 'dark'} x2=".28" y2="1">
          <stop stopColor="#526174" /><stop offset=".5" stopColor="#283442" /><stop offset="1" stopColor="#151c28" />
        </linearGradient>
        <linearGradient id={id + 'face'} x1=".45" x2=".65" y2="1">
          <stop stopColor="#33404f" /><stop offset=".48" stopColor="#132030" /><stop offset="1" stopColor="#080f1a" />
        </linearGradient>
        <linearGradient id={id + 'glass'} x1=".1" x2=".2" y2="1">
          <stop stopColor="#fff" stopOpacity=".3" /><stop offset="1" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={id + 'lights'} x2="0" y2="1">
          <stop stopColor="#e3ffff" /><stop offset="1" stopColor="#56ffd8" />
        </linearGradient>
        <radialGradient id={id + 'shadow'}>
          <stop stopColor="#091019" stopOpacity=".56" /><stop offset="1" stopColor="#091019" stopOpacity="0" />
        </radialGradient>
      </defs>
      <ellipse cx="60" cy="108" rx="51" ry="10" fill={paint('shadow')} />
      <g stroke="#19212c" strokeWidth="2.3" strokeLinejoin="round" strokeLinecap="round">
        <g className="pet-tail">
          <path d="M78 91Q100 99 101 77C102 68 115 68 115 79Q114 111 78 105Z" fill={paint('ear')} />
          <path d="M102 79C102 69 114 70 114 79L113 83L101 81Z" fill="#fff5df" stroke="none" />
          <path d="M102 88L111 92M96 95L101 102" stroke="#bd502a" strokeWidth="4" />
        </g>
        <path d="M34 76Q23 86 24 98Q27 110 55 108Q88 111 88 94Q87 82 78 75Z" fill={paint('dark')} />
        <path d="M28 88Q15 94 22 103Q26 107 33 102L37 92M80 85Q95 87 91 100Q89 107 79 102L74 94" fill={paint('shell')} />
        <path d="M36 78H75Q80 96 69 105H45Q30 100 36 78Z" fill={paint('shell')} />
        <path d="M35 84Q51 92 77 84L76 91Q57 98 36 91Z" fill={paint('ear')} strokeWidth="1.4" />
        <circle cx="55" cy="93" r="5.5" fill="#222d3b" stroke="#fff0c4" strokeWidth="1.8" />
        <circle cx="55" cy="93" r="2.6" fill={paused ? '#ffc375' : live ? '#6bffdb' : '#f9f0d9'} stroke="none" />
        <path d="M31 101C33 94 48 96 48 105Q48 110 37 110Q26 110 31 101ZM62 104C62 96 79 94 80 103Q82 110 71 110Q61 110 62 104Z" fill={paint('shell')} />
        <g className="pet-head">
          <path d="M16 46Q9 10 19 7Q25 4 47 25L71 24Q90 4 97 9Q103 14 96 49Z" fill={paint('shell')} />
          <path d="M15 41Q10 11 19 7Q26 4 45 25L34 40Z" fill={paint('ear')} />
          <path d="M21 32Q18 15 22 15L36 27M80 27L93 16L92 35" fill="#823d2d" stroke="#fdc390" strokeWidth="1.5" />
          <path d="M11 56C11 33 27 21 54 21C83 20 99 30 101 53Q104 77 83 84Q57 93 28 84Q8 78 11 56Z" fill={paint('shell')} />
          <path d="M20 40Q27 26 47 24L45 28Q32 35 20 40Z" fill="#fff" stroke="none" />
          <path d="M70 23Q97 25 99 49Q90 48 80 40Q69 35 70 23Z" stroke="none" fill={paint('ear')} />
          <path d="M11 48Q4 48 5 61Q5 73 14 71L16 50ZM98 48Q108 47 107 60Q107 73 98 72L95 50Z" fill={paint('dark')} />
          <path d="M10 55V64M102 55V64" stroke={live ? '#80ffe1' : '#ffad51'} strokeWidth="3" />
          <path d="M18 56Q18 36 40 35Q56 33 73 35Q94 37 94 56C95 74 82 80 56 80Q16 80 18 56Z" fill={paint('face')} stroke="#a2998e" strokeWidth="2" />
          <path d="M22 56Q23 37 43 38H72Q87 39 90 51Q71 44 51 50Q34 54 22 64Z" fill={paint('glass')} stroke="none" />
          <g fill={paint('lights')} stroke="none" className="pet-eyes">
            <rect x="34" y="47" width="10" height="17" rx="5" />
            <rect x="68" y="47" width="10" height="17" rx="5" />
          </g>
          <path d="M51 63Q56 70 61 63" fill="none" stroke="#8fffe4" strokeWidth="3.1" />
          <path d="M29 65L34 66M78 66L83 65" stroke="#ff9878" strokeOpacity=".9" strokeWidth="3" />
          <path d="M47 26H62" stroke="#c9c1b1" strokeWidth="2" />
          <path d="M48 25H61" stroke="white" strokeWidth="1.3" />
        </g>
      </g>
    </svg>
  );
}
