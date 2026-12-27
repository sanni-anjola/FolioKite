/** The illustration is all local SVG. The foreground stays anchored to the drop area. */
export function Kite({ logo = false }: { logo?: boolean }) {
  return (
    <svg aria-hidden className={logo ? 'logo' : 'kite'} viewBox="0 0 170 150" fill="none">
      <g transform={logo ? 'translate(-10 -2) scale(1.13)' : 'translate(0 1)'}>
        <path
          d="M75 96C80 127 48 109 40 127S18 140 7 134"
          stroke="#1b6658"
          strokeWidth={logo ? 6 : 1.75}
          strokeLinecap="round"
        />
        {!logo && (
          <>
            <path d="m55 111 5 7 8-6 2 11-10-3-4 3z" fill="#ec8352" />
            <path d="m35 126 7 7 7-1-3 9-5-7-8 2z" fill="#e7ac3f" />
          </>
        )}
        <path d="M103 5 150 56 74 105 27 33Z" fill="#f88556" />
        <path d="M103 5 91 45 27 33Z" fill="#ffc16b" />
        <path d="M91 45 74 105 27 33Z" fill="#18856e" />
        <path d="M103 5 150 56 91 45Z" fill="#fb7046" />
        <path d="M91 45 150 56 74 105Z" fill="#0b5347" />
        <path d="M103 5 91 45 74 105 86 43Z" fill="#fff5c8" opacity=".8" />
        <path d="M27 33 91 45 150 56 89 48Z" fill="#fbf4d0" opacity=".8" />
        <path d="m27 33 47 72 17-60Z" fill="#69cdb1" opacity=".28" />
      </g>
    </svg>
  )
}

export function Landscape() {
  return (
    <svg className="landscape" viewBox="0 0 960 454" preserveAspectRatio="none" aria-hidden>
      <defs>
        <linearGradient id="sky" x2="0" y2="1">
          <stop stopColor="#e4f4ee" />
          <stop offset="1" stopColor="#fff8dd" />
        </linearGradient>
        <linearGradient id="hill" x2="0.8" y2="1">
          <stop stopColor="#77b39b" />
          <stop offset="1" stopColor="#afcf9c" />
        </linearGradient>
        <path
          id="pine"
          d="M0 0 -7 18 -4 17 -12 30 -7 29 -15 45 -9 43 -18 59 -2 57 -2 68 2 68 2 57 18 59 9 43 15 45 7 29 12 30 4 17 7 18Z"
        />
        <path
          id="bird"
          d="M0 0q7-1 12 6 1-8 11-11"
          fill="none"
          stroke="#45867a"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <filter id="grain">
          <feTurbulence
            type="fractalNoise"
            baseFrequency=".67"
            numOctaves="3"
            stitchTiles="stitch"
          />
        </filter>
      </defs>
      <path d="M0 0h960v454H0z" fill="url(#sky)" />
      <g fill="#fff" opacity=".84">
        <path d="M50 114q6-10 26-11 0-19 25-16 13-38 50-29 24 6 28 31 26-4 39 15 29 0 35 10Z" />
        <path d="M720 163q12-12 35-12 8-24 34-18 17-38 53-31 31 6 36 34 21-4 32 14 26 1 36 13Z" />
        <path d="M643 64q7-7 19-8 7-25 34-18 13 3 21 18 19 0 26 8Z" />
        <path d="M-20 206q13-34 61-16 10-13 25-7 9 3 13 14 25-3 37 9Z" />
      </g>
      <circle cx="805" cy="271" r="44" fill="#ffce88" />
      <g opacity=".8">
        <use href="#bird" transform="translate(653 149) rotate(12) scale(.8)" />
        <use href="#bird" transform="translate(682 127) scale(.58)" />
        <use href="#bird" transform="translate(251 188) rotate(-8) scale(.68)" />
        <use href="#bird" transform="translate(220 165) scale(.93)" />
      </g>
      <path
        fill="#c1dfc9"
        d="M0 269 70 245 126 271 155 258 238 313 273 301 370 358 480 377 615 349 672 314 709 322 788 271 835 292 935 223 960 232V454H0Z"
      />
      <path
        fill="#a2cbb8"
        d="M0 232 68 275 108 268 205 323 230 316 311 368 412 398H565L698 353 766 325 796 330 895 274 960 268V454H0Z"
      />
      <path fill="url(#hill)" d="M0 280Q104 277 199 337T457 404L620 426Q857 301 960 306V454H0Z" />
      <path fill="#76ae95" d="M960 304Q856 324 791 357T587 408L386 441 960 454Z" />
      <path fill="#559981" d="M0 310Q105 311 237 387T552 433L610 454H0Z" />
      <path fill="#428d77" d="M960 326Q860 340 725 400T438 454H960Z" />
      <path fill="#b9d69f" d="M94 454Q281 383 408 406T810 454Z" />
      <path fill="#76b094" d="M335 454Q479 414 642 405T960 373V454Z" />
      <g fill="#397f6c">
        {Array.from({ length: 42 }, (_, i) => {
          const x = i < 21 ? i * 11 : 960 - (i - 21) * 11
          const s = (1 - Math.min(x, 960 - x) / 350) * (0.75 + ((i * 73) % 9) * 0.095)
          return (
            <use
              key={i}
              href="#pine"
              transform={`translate(${x} ${355 + Math.min(x, 960 - x) * 0.37 - s * 60}) scale(${s})`}
            />
          )
        })}
      </g>
      <path
        fill="#286d5c"
        d="M0 334Q110 356 238 416L433 454H0ZM960 332Q880 368 795 395T592 454H960Z"
      />
      <path fill="#19584b" d="M0 384Q182 407 295 454H0ZM960 380Q835 407 703 454H960Z" />
      <g fill="#175548">
        {[
          [4, 250, 2.4],
          [54, 284, 2],
          [92, 334, 1.35],
          [135, 347, 1.5],
          [166, 380, 0.87],
          [204, 393, 0.88],
          [949, 247, 2.6],
          [900, 294, 1.8],
          [872, 327, 1.33],
          [825, 338, 1.55],
          [787, 374, 1.05],
          [751, 398, 0.85],
        ].map(([x, y, s]) => (
          <use key={x} href="#pine" transform={`translate(${x} ${y}) scale(${s})`} />
        ))}
      </g>
      <path fill="#104b40" d="M0 400Q94 383 249 454H0ZM960 397Q896 391 760 454H960Z" />
      <path filter="url(#grain)" opacity=".10" d="M0 0h960v454H0z" />
    </svg>
  )
}
