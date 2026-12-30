window.__ModuleLoader__.load({
  id: '@local/wiki',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useRef } = React

    /* ------------------------------------------------------------------ */
    /* Host bridge (same-origin; see index.js registerBridge)              */
    /* ------------------------------------------------------------------ */

    async function call(method, args) {
      try {
        const response = await fetch('/api/wiki', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ method, args: args || {} }),
          credentials: 'same-origin',
        })
        if (!response.ok) {
          const detail = await response.text().catch(() => '')
          return { ok: false, error: `HTTP ${response.status}${detail ? `：${detail.slice(0, 200)}` : ''}` }
        }
        return await response.json()
      } catch (error) {
        return { ok: false, error: String(error?.message || error) }
      }
    }

    /** One date format everywhere: YYYY-MM-DD, never a locale-dependent string. */
    function formatDate(value) {
      const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})/)
      return match ? `${match[1]}-${match[2]}-${match[3]}` : ''
    }

    /* ------------------------------------------------------------------ */
    /* Icon geometry — static precomputed transforms, ZERO runtime DOM work */
    /* ------------------------------------------------------------------ */

    const MARK_BOX = 76
    const MARK_TARGET_AREA = 56 * 56

    /**
     * Pure viewBox fitting for uploaded icons: host `parseSvgIcon` already
     * normalised every uploaded SVG's viewBox origin to `0 0` (content shifted
     * by `-vx -vy`), so fitting `vw × vh` into the 100×100 tile is exact geometry
     * with NO DOM measurement needed.
     */
    function fitViewBoxTransform(vw, vh) {
      const w = Number(vw) > 0 ? Number(vw) : 24
      const h = Number(vh) > 0 ? Number(vh) : 24
      const scale = Math.min(Math.sqrt(MARK_TARGET_AREA / (w * h)), MARK_BOX / Math.max(w, h))
      const tx = (100 - w * scale) / 2
      const ty = (100 - h * scale) / 2
      return `translate(${tx.toFixed(3)} ${ty.toFixed(3)}) scale(${scale.toFixed(5)})`
    }

    /* ------------------------------------------------------------------ */
    /* Category icons — colourful brand marks drawn as SVG paths           */
    /* ------------------------------------------------------------------ */

    /**
     * Official brand marks (Simple Icons / Debian openlogo path data) kept in a
     * 24×24 box. `color` is the brand colour and is used ONLY for the mark
     * itself — every tile uses the same neutral grey template, so icons never
     * clash with the panel theme and a new brand only needs a colour + a path.
     */
    const ICONS = {
      debian: {
        // Official Debian OpenLogo geometry in its 87×108 box; official red #A80030 is kept in
        // light mode, while dark mode uses a lighter sibling (#E8355F) for legibility (~3.4:1).
        color: '#A80030',
        darkColor: '#E8355F',
        viewBox: '0 0 87.041 108.445',
        transform: 'translate(24.951 18.761) scale(0.57611)',
        paths: [
          'M51.986,57.297c-1.797,0.025,0.34,0.926,2.686,1.287c0.648-0.506,1.236-1.018,1.76-1.516C54.971,57.426,53.484,57.434,51.986,57.297',
          'M61.631,54.893c1.07-1.477,1.85-3.094,2.125-4.766c-0.24,1.192-0.887,2.221-1.496,3.307c-3.359,2.115-0.316-1.256-0.002-2.537C58.646,55.443,61.762,53.623,61.631,54.893',
          'M65.191,45.629c0.217-3.236-0.637-2.213-0.924-0.978C64.602,44.825,64.867,46.932,65.191,45.629',
          'M45.172,1.399c0.959,0.172,2.072,0.304,1.916,0.533C48.137,1.702,48.375,1.49,45.172,1.399',
          'M47.088,1.932l-0.678,0.14l0.631-0.056L47.088,1.932',
          'M76.992,46.856c0.107,2.906-0.85,4.316-1.713,6.812l-1.553,0.776c-1.271,2.468,0.123,1.567-0.787,3.53c-1.984,1.764-6.021,5.52-7.313,5.863c-0.943-0.021,0.639-1.113,0.846-1.541c-2.656,1.824-2.131,2.738-6.193,3.846l-0.119-0.264c-10.018,4.713-23.934-4.627-23.751-17.371c-0.107,0.809-0.304,0.607-0.526,0.934c-0.517-6.557,3.028-13.143,9.007-15.832c5.848-2.895,12.704-1.707,16.893,2.197c-2.301-3.014-6.881-6.209-12.309-5.91c-5.317,0.084-10.291,3.463-11.951,7.131c-2.724,1.715-3.04,6.611-4.227,7.507C31.699,56.271,36.3,61.342,44.083,67.307c1.225,0.826,0.345,0.951,0.511,1.58c-2.586-1.211-4.954-3.039-6.901-5.277c1.033,1.512,2.148,2.982,3.589,4.137c-2.438-0.826-5.695-5.908-6.646-6.115c4.203,7.525,17.052,13.197,23.78,10.383c-3.113,0.115-7.068,0.064-10.566-1.229c-1.469-0.756-3.467-2.322-3.11-2.615c9.182,3.43,18.667,2.598,26.612-3.771c2.021-1.574,4.229-4.252,4.867-4.289c-0.961,1.445,0.164,0.695-0.574,1.971c2.014-3.248-0.875-1.322,2.082-5.609l1.092,1.504c-0.406-2.696,3.348-5.97,2.967-10.234c0.861-1.304,0.961,1.403,0.047,4.403c1.268-3.328,0.334-3.863,0.66-6.609c0.352,0.923,0.814,1.904,1.051,2.878c-0.826-3.216,0.848-5.416,1.262-7.285c-0.408-0.181-1.275,1.422-1.473-2.377c0.029-1.65,0.459-0.865,0.625-1.271c-0.324-0.186-1.174-1.451-1.691-3.877c0.375-0.57,1.002,1.478,1.512,1.562c-0.328-1.929-0.893-3.4-0.916-4.88c-1.49-3.114-0.527,0.415-1.736-1.337c-1.586-4.947,1.316-1.148,1.512-3.396c2.404,3.483,3.775,8.881,4.404,11.117c-0.48-2.726-1.256-5.367-2.203-7.922c0.73,0.307-1.176-5.609,0.949-1.691c-2.27-8.352-9.715-16.156-16.564-19.818c0.838,0.767,1.896,1.73,1.516,1.881c-3.406-2.028-2.807-2.186-3.295-3.043c-2.775-1.129-2.957,0.091-4.795,0.002c-5.23-2.774-6.238-2.479-11.051-4.217l0.219,1.023c-3.465-1.154-4.037,0.438-7.782,0.004c-0.228-0.178,1.2-0.644,2.375-0.815c-3.35,0.442-3.193-0.66-6.471,0.122c0.808-0.567,1.662-0.942,2.524-1.424c-2.732,0.166-6.522,1.59-5.352,0.295c-4.456,1.988-12.37,4.779-16.811,8.943l-0.14-0.933c-2.035,2.443-8.874,7.296-9.419,10.46l-0.544,0.127c-1.059,1.793-1.744,3.825-2.584,5.67c-1.385,2.36-2.03,0.908-1.833,1.278c-2.724,5.523-4.077,10.164-5.246,13.97c0.833,1.245,0.02,7.495,0.335,12.497c-1.368,24.704,17.338,48.69,37.785,54.228c2.997,1.072,7.454,1.031,11.245,1.141c-4.473-1.279-5.051-0.678-9.408-2.197c-3.143-1.48-3.832-3.17-6.058-5.102l0.881,1.557c-4.366-1.545-2.539-1.912-6.091-3.037l0.941-1.229c-1.415-0.107-3.748-2.385-4.386-3.646l-1.548,0.061c-1.86-2.295-2.851-3.949-2.779-5.23l-0.5,0.891c-0.567-0.973-6.843-8.607-3.587-6.83c-0.605-0.553-1.409-0.9-2.281-2.484l0.663-0.758c-1.567-2.016-2.884-4.6-2.784-5.461c0.836,1.129,1.416,1.34,1.99,1.533c-3.957-9.818-4.179-0.541-7.176-9.994l0.634-0.051c-0.486-0.732-0.781-1.527-1.172-2.307l0.276-2.75C4.667,58.121,6.719,47.409,7.13,41.534c0.285-2.389,2.378-4.932,3.97-8.92l-0.97-0.167c1.854-3.234,10.586-12.988,14.63-12.486c1.959-2.461-0.389-0.009-0.772-0.629c4.303-4.453,5.656-3.146,8.56-3.947c3.132-1.859-2.688,0.725-1.203-0.709c5.414-1.383,3.837-3.144,10.9-3.846c0.745,0.424-1.729,0.655-2.35,1.205c4.511-2.207,14.275-1.705,20.617,1.225c7.359,3.439,15.627,13.605,15.953,23.17l0.371,0.1c-0.188,3.802,0.582,8.199-0.752,12.238L76.992,46.856',
          'M32.372,59.764l-0.252,1.26c1.181,1.604,2.118,3.342,3.626,4.596C34.661,63.502,33.855,62.627,32.372,59.764',
          'M35.164,59.654c-0.625-0.691-0.995-1.523-1.409-2.352c0.396,1.457,1.207,2.709,1.962,3.982L35.164,59.654',
          'M84.568,48.916l-0.264,0.662c-0.484,3.438-1.529,6.84-3.131,9.994C82.943,56.244,84.088,52.604,84.568,48.916',
          'M45.527,0.537C46.742,0.092,48.514,0.293,49.803,0c-1.68,0.141-3.352,0.225-5.003,0.438L45.527,0.537',
          'M2.872,23.219c0.28,2.592-1.95,3.598,0.494,1.889C4.676,22.157,2.854,24.293,2.872,23.219',
          'M0,35.215c0.563-1.728,0.665-2.766,0.88-3.766C-0.676,33.438,0.164,33.862,0,35.215',
        ],
      },
      github: {
        color: '#181717',
        transform: 'translate(21.647 21.647) scale(2.36277)',
        path: 'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12',
      },
      docker: {
        color: '#2496ED',
        transform: 'translate(13.339 13.339) scale(3.05505)',
        path: 'M20.5 5A2.5 2.5 0 0 0 18 7.5 2.5 2.5 0 0 0 15.5 5H12v2a3 3 0 0 0 3 3h1.5v1.5H15A4.5 4.5 0 0 1 10.5 7V5H4a4 4 0 0 0-4 4v6a4 4 0 0 0 4 4h11a4 4 0 0 0 4-4v-5h2a3 3 0 0 0 3-3V5Z',
      },
      ubuntu: {
        color: '#E95420',
        transform: 'translate(21.454 21.453) scale(2.37880)',
        path: 'M17.61.455a3.41 3.41 0 0 0-3.41 3.41 3.41 3.41 0 0 0 3.41 3.41 3.41 3.41 0 0 0 3.41-3.41 3.41 3.41 0 0 0-3.41-3.41zM12.92.8C8.923.777 5.137 2.941 3.148 6.451a4.5 4.5 0 0 1 .26-.007 4.92 4.92 0 0 1 2.585.737A8.316 8.316 0 0 1 12.688 3.6 4.944 4.944 0 0 1 13.723.834 11.008 11.008 0 0 0 12.92.8zm9.226 4.994a4.915 4.915 0 0 1-1.918 2.246 8.36 8.36 0 0 1-.273 8.303 4.89 4.89 0 0 1 1.632 2.54 11.156 11.156 0 0 0 .559-13.089zM3.41 7.932A3.41 3.41 0 0 0 0 11.342a3.41 3.41 0 0 0 3.41 3.409 3.41 3.41 0 0 0 3.41-3.41 3.41 3.41 0 0 0-3.41-3.41zm2.027 7.866a4.908 4.908 0 0 1-2.915.358 11.1 11.1 0 0 0 7.991 6.698 11.234 11.234 0 0 0 2.422.249 4.879 4.879 0 0 1-.999-2.85 8.484 8.484 0 0 1-.836-.136 8.304 8.304 0 0 1-5.663-4.32zm11.405.928a3.41 3.41 0 0 0-3.41 3.41 3.41 3.41 0 0 0 3.41 3.41 3.41 3.41 0 0 0 3.41-3.41 3.41 3.41 0 0 0-3.41-3.41z',
      },
      node: {
        color: '#5FA04E',
        transform: 'translate(20.263 20.268) scale(2.47775)',
        path: 'M11.998 24a1.9 1.9 0 0 1-.922-.247l-2.936-1.737c-.438-.245-.224-.332-.08-.383.585-.203.703-.25 1.328-.604.065-.037.151-.023.218.017l2.256 1.339a.36.36 0 0 0 .272 0l8.795-5.076a.29.29 0 0 0 .134-.238V6.921a.29.29 0 0 0-.137-.242L12.135 1.607a.28.28 0 0 0-.271 0L3.075 6.68A.29.29 0 0 0 2.936 6.921v10.15a.28.28 0 0 0 .139.235l2.409 1.392c1.307.654 2.108-.116 2.108-.89V7.787a.254.254 0 0 1 .256-.253h1.115c.139 0 .255.112.255.253v10.021c0 1.745-.95 2.745-2.604 2.745-.508 0-.909 0-2.026-.551l-2.306-1.327a1.86 1.86 0 0 1-.922-1.604V6.921a1.86 1.86 0 0 1 .922-1.603l8.795-5.082a1.92 1.92 0 0 1 1.848 0l8.794 5.082a1.86 1.86 0 0 1 .924 1.603v10.15a1.86 1.86 0 0 1-.924 1.604l-8.794 5.078a1.9 1.9 0 0 1-.926.247m7.101-10.007c0-1.9-1.284-2.406-3.987-2.763-2.731-.361-3.009-.548-3.009-1.187 0-.528.235-1.233 2.258-1.233 1.807 0 2.473.389 2.747 1.607a.26.26 0 0 0 .247.199h1.141a.26.26 0 0 0 .253-.277c-.177-2.098-1.571-3.076-4.388-3.076-2.508 0-4.004 1.058-4.004 2.833 0 1.925 1.488 2.457 3.895 2.695 2.88.282 3.103.703 3.103 1.269 0 .983-.789 1.402-2.642 1.402-2.327 0-2.839-.584-3.011-1.742a.26.26 0 0 0-.253-.215h-1.137a.254.254 0 0 0-.254.253c0 1.482.806 3.248 4.655 3.248 2.787 0 4.385-1.097 4.385-3.014',
      },
      python: {
        color: '#3776AB',
        transform: 'translate(21.847 21.846) scale(2.34621)',
        path: 'M11.858 0c-.978.005-1.913.088-2.736.234C6.7.662 6.26 1.558 6.26 3.21v2.182h5.725v.727H4.111c-1.664 0-3.121 1-3.577 2.903-.526 2.181-.549 3.542 0 5.82.407 1.694 1.379 2.902 3.043 2.902h1.969v-2.616c0-1.89 1.635-3.557 3.576-3.557h5.72c1.591 0 2.862-1.31 2.862-2.91v-5.45c0-1.553-1.309-2.718-2.863-2.977A18 18 0 0 0 11.858 0M8.762 1.755c.591 0 1.074.491 1.074 1.095 0 .601-.483 1.087-1.074 1.087A1.08 1.08 0 0 1 7.688 2.85c0-.604.48-1.095 1.074-1.095m9.656 4.364v2.543c0 1.971-1.671 3.63-3.577 3.63H9.122c-1.566 0-2.862 1.34-2.862 2.91v5.452c0 1.551 1.349 2.464 2.862 2.91 1.813.532 3.55.628 5.72 0 1.44-.418 2.862-1.258 2.862-2.91V18.47h-5.719v-.727h8.582c1.664 0 2.284-1.16 2.862-2.903.598-1.793.573-3.518 0-5.819-.41-1.656-1.196-2.903-2.862-2.903zm-3.216 13.807a1.08 1.08 0 0 1 1.074 1.088c0 .604-.48 1.094-1.074 1.094-.592 0-1.075-.49-1.075-1.094 0-.601.483-1.088 1.075-1.088',
      },
      windows: {
        color: '#0078D4',
        transform: 'translate(22.000 22.000) scale(2.33333)',
        path: 'M0 3.449 9.75 2.1v9.451H0m10.949-9.602L24 0v11.4H10.949M0 12.6h9.75v9.451L0 20.699M10.949 12.6H24V24l-12.9-1.801',
      },
      network: {
        color: '#34C759',
        transform: 'translate(13.324 16.722) scale(2.93406)',
        path: 'M12 2a3 3 0 0 0-1.4 5.65v2.2L5 13v2.1a3 3 0 1 0 2 0v-1.2l4.4-2.5v3.4a3 3 0 1 0 2 0v-3.4L18 13.9v1.2a3 3 0 1 0 2 0V13l-5.6-3.15v-2.2A3 3 0 0 0 12 2Z',
      },
      database: {
        color: '#AF52DE',
        transform: 'translate(11.458 13.064) scale(3.21182)',
        path: 'M12 2c-4.4 0-8 1.6-8 3.5S7.6 9 12 9s8-1.6 8-3.5S16.4 2 12 2ZM4 8.4v3.1c0 1.9 3.6 3.5 8 3.5s8-1.6 8-3.5V8.4c-1.6 1.2-4.6 1.9-8 1.9s-6.4-.7-8-1.9Zm0 5.6v3.5c0 1.9 3.6 3.5 8 3.5s8-1.6 8-3.5V14c-1.6 1.2-4.6 1.9-8 1.9S5.6 15.2 4 14Z',
      },
      cloud: {
        color: '#5AC8FA',
        transform: 'translate(7.587 12.572) scale(3.35966)',
        path: 'M18 18H7a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 8.5a4.75 4.75 0 0 1 0 9.5Z',
      },
      tool: {
        color: '#8E8E93',
        transform: 'translate(13.016 15.112) scale(2.99465)',
        path: 'M14.7 2.3a5.5 5.5 0 0 0-4.9 7.9L3 17v4h4l6.8-6.8a5.5 5.5 0 0 0 7.9-4.9l-2.9 2.9-2.4-2.4 2.3-3Z',
      },
      bulb: {
        color: '#FF9F0A',
        transform: 'translate(4.419 8.217) scale(3.79845)',
        path: 'M12 2a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2v.6h5v-.6c0-.8.4-1.5 1-2A6 6 0 0 0 12 2ZM9.5 17h5v1.2a1.8 1.8 0 0 1-1.8 1.8h-1.4a1.8 1.8 0 0 1-1.8-1.8V17Z',
      },
      cube: {
        color: '#5856D6',
        transform: 'translate(14.582 14.582) scale(2.95146)',
        path: 'M12 2 3 7v10l9 5 9-5V7l-9-5Zm0 2.3 6.5 3.6L12 11.5 5.5 7.9 12 4.3ZM5 9.6l6 3.3v6.3l-6-3.3V9.6Zm8 9.6v-6.3l6-3.3v6.3l-6 3.3Z',
      },
      chart: {
        color: '#FF9500',
        transform: 'translate(8.000 8.000) scale(3.50000)',
        path: 'M4 20V10h3v10H4Zm6.5 0V4h3v16h-3ZM17 20v-7h3v7h-3Z',
      },
      archive: {
        color: '#8E8E93',
        transform: 'translate(10.402 10.402) scale(3.29983)',
        path: 'M3 4h18v4H3V4Zm1 5h16v11H4V9Zm5 3v2h6v-2H9Z',
      },
      book: {
        color: '#007AFF',
        transform: 'translate(10.402 10.402) scale(3.29983)',
        path: 'M4 3h7a3 3 0 0 1 3 3v15a3 3 0 0 0-3-3H4V3Zm16 0h-5a3 3 0 0 0-3 3v15a3 3 0 0 1 3-3h5V3Z',
      },
      folder: {
        color: '#8E8E93',
        transform: 'translate(10.402 10.402) scale(3.29983)',
        path: 'M3 6a2 2 0 0 1 2-2h4.5l2 2H19a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6Z',
      },
    }

    /** Continuous-curvature squircle path for a 100×100 box (computed once). */
    const SQUIRCLE_PATH = [
      'M50 0',
      'C 74.5 0 88 3.2 94.4 9.6 100.8 16 100 24.7 100 50',
      'C 100 75.3 100.8 84 94.4 90.4 88 96.8 74.5 100 50 100',
      'C 25.5 100 12 96.8 5.6 90.4 -.8 84 0 75.3 0 50',
      'C 0 24.7 -.8 16 5.6 9.6 12 3.2 25.5 0 50 0 Z',
    ].join(' ')

    /**
     * Relative luminance (WCAG) of a #rrggbb colour, 0..1.
     * Used to decide whether a brand colour can be dropped straight onto the
     * dark neutral tile or needs lightening first.
     */
    function luminance(hex) {
      const value = String(hex || '').replace('#', '')
      if (value.length !== 6) return 0.5
      const channel = (index) => {
        const v = parseInt(value.slice(index, index + 2), 16) / 255
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
      }
      return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4)
    }

    /** Mix a colour toward white (`amount` > 0) or black (`amount` < 0). */
    function mixToward(hex, amount) {
      const value = String(hex || '').replace('#', '')
      if (value.length !== 6) return hex
      const rgb = [0, 2, 4].map(i => parseInt(value.slice(i, i + 2), 16))
      const goal = amount >= 0 ? 255 : 0
      const out = rgb.map(c => Math.round(c + (goal - c) * Math.abs(amount)))
      return '#' + out.map(c => c.toString(16).padStart(2, '0')).join('')
    }

    /**
     * Keep a brand colour legible on the shared neutral tile without
     * repainting it. The tile is mid-grey, so only two families actually fail:
     * near-black marks (GitHub) on the dark tile and light-grey marks (folder)
     * on the light tile. Everything else keeps its official colour untouched —
     * the brand identity matters more than a marginal contrast gain.
     *
     * `tileLum` is the luminance of the tile behind the mark.
     */
    function adaptMarkColor(hex, tileLum) {
      const contrast = (a, b) => {
        const hi = Math.max(a, b); const lo = Math.min(a, b)
        return (hi + 0.05) / (lo + 0.05)
      }
      const FLOOR = 3.0      // everything below this gets corrected
      const TARGET = 3.2     // corrected just past the threshold, no further
      let out = hex
      let current = luminance(out)
      if (contrast(current, tileLum) >= FLOOR) return hex
      // Walk toward the opposite end until the target is reached.
      const direction = tileLum > 0.5 ? -0.03 : 0.03
      for (let step = 0; step < 30 && contrast(luminance(out), tileLum) < TARGET; step += 1) {
        out = mixToward(out, direction)
      }
      return out
    }

    const EMOJI_RE = /^(?:\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*)*|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)$/u

    /**
     * ONE icon template for every category. Geometry comes from static data:
     *  - built-in brand marks: `brand.transform` (precomputed offline ink-box fit);
     *  - uploaded SVGs: `fitViewBoxTransform(vw, vh)` over their origin-normalised viewBox.
     * Pure render: zero DOM measurement, zero side-effects, zero mutable caches.
     */
    const CategoryIcon = React.memo(function CategoryIcon({ icon, size = 15, plain = false, library }) {
      const clean = String(icon || 'folder').trim()
      if (!clean) return null
      const key = clean.toLowerCase()
      const uploaded = library && library[key]
      const known = ICONS[key]

      if (!uploaded && !known && EMOJI_RE.test(clean)) {
        return h('span', {
          className: 'aw-cat-emoji',
          style: { fontSize: size * 0.78, lineHeight: 1, width: size, height: size },
          'aria-hidden': true,
        }, clean)
      }

      let transform
      let innerNodes = null
      let inlineHtml = null
      if (uploaded) {
        const [, , vw, vh] = String(uploaded.viewBox || '0 0 24 24').split(/[\s,]+/).map(Number)
        transform = fitViewBoxTransform(vw, vh)
        inlineHtml = String(uploaded.body || '')
      } else {
        const b = known || ICONS.folder
        transform = b.transform
        innerNodes = (b.paths || [b.path]).map((d, n) => h('path', { key: n, d, className: 'aw-mark' }))
      }

      // ONE mark wrapper for both plain & tile, uploaded & builtin: `aw-mark`
      // supplies theme-aware default fill/stroke so unstyled paths never render black-on-dark.
      const markNode = inlineHtml !== null
        ? h('g', { transform, className: 'aw-mark', dangerouslySetInnerHTML: { __html: inlineHtml } })
        : h('g', { transform }, innerNodes)

      const brand = known || ICONS.folder
      const baseColor = uploaded ? '#8e8e93' : brand.color
      const markVars = {
        '--aw-mark': baseColor,
        '--aw-mark-light': adaptMarkColor(baseColor, 0.75),
        '--aw-mark-dark': (!uploaded && brand.darkColor) ? brand.darkColor : adaptMarkColor(baseColor, 0.026),
      }

      if (plain) {
        return h('span', {
          className: 'aw-cat-plain',
          style: { width: size, height: size, ...markVars },
          'aria-hidden': true,
        },
          h('svg', { width: size, height: size, viewBox: '0 0 100 100', 'aria-hidden': true, style: { display: 'block' } }, markNode))
      }

      return h('span', {
        className: 'aw-cat-tile',
        style: { width: size, height: size, ...markVars },
        'aria-hidden': true,
      },
        h('svg', { width: size, height: size, viewBox: '0 0 100 100', 'aria-hidden': true, style: { display: 'block' } },
          h('path', { d: SQUIRCLE_PATH, className: 'aw-tile-fill' }),
          h('path', { d: SQUIRCLE_PATH, className: 'aw-tile-rim', fill: 'none', strokeWidth: '1.1' }),
          markNode))
    })

    /* ------------------------------------------------------------------ */
    /* Markdown renderer (React nodes only, no innerHTML)                  */
    /* ------------------------------------------------------------------ */

    function renderInline(text, keyPrefix) {
      const nodes = []
      const pattern = /(\*\*[^*]+\*\*|`[^`]+`|!?\[[^\]]+\]\([^)]+\))/g
      let last = 0
      let match
      let i = 0
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > last) nodes.push(text.slice(last, match.index))
        const token = match[0]
        const key = `${keyPrefix}-i${i++}`
        if (token.startsWith('**')) nodes.push(h('strong', { key }, renderInline(token.slice(2, -2), key)))
        else if (token.startsWith('`')) nodes.push(h('code', { key, className: 'aw-code-inline' }, token.slice(1, -1)))
        else {
          const img = token.match(/^!\[([^\]]*)\]\(([^)]+)\)$/)
          const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/)
          if (img) {
            // Remote http(s) images render inline (lazy, no referrer); local
            // relative paths are shown as a labelled placeholder (never fetch
            // arbitrary local paths through a viewer URL).
            if (/^https?:\/\//i.test(img[2])) {
              nodes.push(h('img', { key, src: img[2], alt: img[1] || '', title: img[1] || img[2], loading: 'lazy', referrerPolicy: 'no-referrer', className: 'aw-md-img' }))
            } else {
              nodes.push(h('span', { key, className: 'aw-md-missing-img', title: '本地相对路径图片不支持预览' }, `[图片：${img[1] || img[2]}]`))
            }
          } else if (link && /^https?:\/\//i.test(link[2])) {
            nodes.push(h('a', { key, href: link[2], target: '_blank', rel: 'noreferrer noopener' }, link[1]))
          } else if (link) {
            nodes.push(h('span', { key, title: link[2] }, link[1]))
          } else nodes.push(token)
        }
        last = match.index + token.length
      }
      if (last < text.length) nodes.push(text.slice(last))
      return nodes
    }

    // Collapse only fences that dominate the screen (>80 lines or >4000 chars).
    const COLLAPSE_MIN_LINES = 80
    const COLLAPSE_MIN_CHARS = 4000
    const COLLAPSED_HEIGHT = 330

    /**
     * A fenced code block with a copy button.
     *
     * Clipboard access needs a user gesture and can be blocked, so the button
     * falls back to selecting the text when `navigator.clipboard` is missing or
     * the write is rejected. The label reports which one actually happened —
     * never claim "copied" when nothing reached the clipboard.
     */
    function CodeBlock({ code }) {
      const [state, setState] = useState('idle')
      const [expanded, setExpanded] = useState(false)
      const preRef = useRef(null)
      const lineCount = code.split('\n').length
      const collapsible = lineCount > COLLAPSE_MIN_LINES || code.length > COLLAPSE_MIN_CHARS

      const copy = async () => {
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(code)
            setState('copied')
            return
          }
        } catch {}
        // Older WebViews expose no async clipboard. Select the block and try
        // the legacy command, which still works from a real click handler.
        try {
          const range = document.createRange()
          range.selectNodeContents(preRef.current)
          const sel = window.getSelection()
          sel.removeAllRanges()
          sel.addRange(range)
          if (document.execCommand && document.execCommand('copy')) setState('copied')
          else setState('selected')
        } catch {
          setState('failed')
        }
      }

      const label = state === 'copied' ? '已复制'
        : state === 'selected' ? '已选中'
        : state === 'failed' ? '复制失败'
        : '复制'

      return h('div', { className: 'aw-code-wrap' },
        h('button', {
          type: 'button',
          className: `aw-copy${state === 'copied' ? ' done' : ''}`,
          onClick: copy,
          onBlur: () => setState('idle'),
          onMouseLeave: () => setState('idle'), // no auto-reset timer — resets on mouse leave / blur
          title: '复制全部代码',
          'aria-label': '复制代码',
        }, label),
        h('div', {
          // The collapsed class carries the bottom fade mask; omitted when expanded.
          className: collapsible && !expanded ? 'aw-code-view aw-code-view-collapsed' : 'aw-code-view',
          style: collapsible && !expanded ? { maxHeight: `${COLLAPSED_HEIGHT}px` } : undefined,
        }, h('pre', { className: 'aw-code-block', ref: preRef }, h('code', null, code))),
        collapsible ? h('button', {
          type: 'button',
          className: 'aw-code-expand',
          onClick: () => setExpanded(v => !v),
          title: expanded ? '收起代码' : '展开全部代码',
        }, expanded ? '收起代码' : `展开全部代码（${lineCount} 行）`) : null)
    }

    /**
     * THE single block-line classifier: returns `{ type, ...meta }` for ONE line.
     * Every branch of `Markdown` below corresponds 1:1 to a `type` here — there is no second parser.
     * Each branch consumes its own line type, so `index` always advances.
     * Body headings render at `level + 1` (capped at h6) to stay below the panel's own h1.
     */
    function classifyBlockLine(line) {
      const fenceOpen = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/)
      if (fenceOpen) return { type: 'fence', ch: fenceOpen[1][0], len: fenceOpen[1].length }
      const heading = line.match(/^(#{1,6})\s+(.*)$/)
      if (heading) return { type: 'heading', level: Math.min(6, heading[1].length + 1), text: heading[2] }
      if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) return { type: 'hr' }
      const ul = line.match(/^\s*[-*+]\s+(.*)$/)
      if (ul) return { type: 'ul', item: ul[1] }
      const ol = line.match(/^\s*\d+\.\s+(.*)$/)
      if (ol) return { type: 'ol', item: ol[1] }
      if (/^\s*\|.*\|\s*$/.test(line)) return { type: 'table' }
      const q = line.match(/^\s*>\s?(.*)$/)
      if (q) return { type: 'quote', text: q[1] }
      if (!line.trim()) return { type: 'blank' }
      return { type: 'text', text: line }
    }

    function Markdown({ text }) {
      const lines = String(text || '').split(/\r?\n/)
      const types = lines.map(classifyBlockLine)
      const blocks = []
      let index = 0
      while (index < lines.length) {
        const cur = types[index]
        const key = `b${blocks.length}`
        if (cur.type === 'blank') { index += 1; continue }
        if (cur.type === 'fence') {
          const code = []
          index += 1
          while (index < lines.length) {
            const m = lines[index].match(/^\s{0,3}(`{3,}|~{3,})\s*$/)
            if (m && m[1][0] === cur.ch && m[1].length >= cur.len) { index += 1; break }
            code.push(lines[index])
            index += 1
          }
          blocks.push(h(CodeBlock, { key, code: code.join('\n') }))
          continue
        }
        if (cur.type === 'heading') {
          blocks.push(h(`h${cur.level}`, { key, className: 'aw-md-heading' }, renderInline(cur.text, `h${blocks.length}`)))
          index += 1
          continue
        }
        if (cur.type === 'hr') {
          blocks.push(h('hr', { key, className: 'aw-md-rule' }))
          index += 1
          continue
        }
        if (cur.type === 'ul' || cur.type === 'ol') {
          const items = []
          while (index < lines.length && (types[index].type === 'ul' || types[index].type === 'ol')) {
            items.push(types[index].item)
            index += 1
          }
          blocks.push(h(cur.type === 'ol' ? 'ol' : 'ul', { key, className: 'aw-md-list' },
            items.map((item, n) => h('li', { key: n }, renderInline(item, `l${blocks.length}-${n}`)))))
          continue
        }
        if (cur.type === 'table') {
          const rows = []
          while (index < lines.length && types[index].type === 'table') {
            const cells = lines[index].trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim())
            if (!cells.every(cell => /^:?-{2,}:?$/.test(cell))) rows.push(cells)
            index += 1
          }
          if (rows.length) {
            blocks.push(h('div', { key, className: 'aw-table-wrap' },
              h('table', { className: 'aw-md-table' },
                h('tbody', null, rows.map((cells, r) => h('tr', { key: r },
                  cells.map((cell, c) => h(r === 0 ? 'th' : 'td', { key: c }, renderInline(cell, `t${r}-${c}`)))))))))
          }
          continue
        }
        if (cur.type === 'quote') {
          const quote = []
          while (index < lines.length && types[index].type === 'quote') {
            quote.push(types[index].text)
            index += 1
          }
          blocks.push(h('blockquote', { key, className: 'aw-md-quote' }, renderInline(quote.join(' '), `q${blocks.length}`)))
          continue
        }
        // `cur.type === 'text'`: consume all consecutive `text` lines (at least 1, so index always advances).
        const paragraph = []
        while (index < lines.length && types[index].type === 'text') {
          paragraph.push(lines[index])
          index += 1
        }
        blocks.push(h('p', { key, className: 'aw-md-p' }, renderInline(paragraph.join(' '), `p${blocks.length}`)))
      }
      return h('div', { className: 'aw-markdown' }, blocks)
    }

    /* ------------------------------------------------------------------ */
    /* Styles                                                              */
    /* ------------------------------------------------------------------ */

    const CSS = `
      .aw-root { --aw-blue: var(--dsw-alias-button-info-fill, #007aff); --aw-on-blue: #ffffff; --aw-surface: var(--dsw-alias-bg-layer-1, #ffffff); --aw-surface-2: var(--dsw-alias-bg-layer-2, rgba(120,120,128,.08)); --aw-hairline: var(--dsw-alias-border-l1, rgba(60,60,67,.12)); --aw-fs: 17px; position: relative; display: flex; flex-direction: column; height: 100%; min-height: 0; font-family: 'SF Pro Text', 'SF Pro Display', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif; font-size: var(--aw-fs); color: var(--dsw-alias-label-primary, #1c1c1e); background: var(--dsw-alias-bg-base, #f2f2f7); box-sizing: border-box; color-scheme: light dark; -webkit-font-smoothing: antialiased; }
      body[data-ds-dark-theme] .aw-root { --aw-blue: var(--dsw-alias-button-info-fill, #0a84ff); --aw-on-blue: #ffffff; --aw-surface: var(--dsw-alias-bg-layer-1, #1c1c1e); --aw-surface-2: var(--dsw-alias-bg-layer-2, #2c2c2e); --aw-hairline: var(--dsw-alias-border-l1, rgba(84,84,88,.55)); }
      .aw-root * { box-sizing: border-box; }
      .aw-root button, .aw-root input, .aw-root textarea, .aw-root select { font-family: inherit; font-size: inherit; }
      .aw-header { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 14px 20px; padding: 20px 24px 14px; }
      .aw-title { font-size: 22px; line-height: 1.25; font-weight: 700; letter-spacing: -.4px; margin: 0; color: var(--dsw-alias-label-primary, #1c1c1e); }
      .aw-subtitle { font-size: 13px; line-height: 1.45; font-weight: 400; color: var(--dsw-alias-label-secondary, #8e8e93); margin: 6px 0 0; }
      /* One toolbar button geometry shared by 返回 / 新建 — only fill differs. */
      .aw-tb {
        display: inline-flex; align-items: center; justify-content: center; gap: 5px;
        height: calc(var(--aw-fs) * 1.62); min-width: calc(var(--aw-fs) * 1.62);
        padding: 0 12px; border: 0; border-radius: 8px;
        font-size: calc(var(--aw-fs) * 0.82); font-weight: 500; line-height: 1;
        letter-spacing: -.15px; white-space: nowrap; cursor: pointer;
        box-shadow: 0 0 0 .5px var(--aw-hairline);
        transition: background .12s ease, filter .12s ease, transform .12s ease;
        -webkit-user-select: none; user-select: none;
      }
      .aw-tb:active { transform: scale(.97); }
      .aw-tb > svg { flex: none; }
      /* Secondary: same surface as a macOS toolbar segment. */
      .aw-tb.secondary { background: var(--aw-surface); color: var(--dsw-alias-label-primary, #1c1c1e); }
      .aw-tb.secondary:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(120,120,128,.14)); }
      /* Primary: accent fill with the same 8px geometry. */
      .aw-tb.primary { background: var(--aw-blue); color: var(--aw-on-blue); }
      .aw-tb.primary:hover { filter: brightness(1.06); }
      .aw-tb.primary:active { filter: brightness(.95); }
      .aw-body { flex: 1; overflow-y: auto; padding: 2px 24px 26px; }
      .aw-upper { flex: 1; min-height: 0; display: flex; flex-direction: column; }
      .aw-upper .aw-body { flex: 1; min-height: 0; }
      /* Home screen: as many fixed 80px columns as the panel can hold, icon on
         top, caption underneath. Columns keep their natural 80px rather than
         stretching, and the COUNT follows the panel width. */
      .aw-grid { display: grid; grid-template-columns: repeat(auto-fill, 80px); gap: 14px 10px; padding: 6px 2px 4px; justify-content: start; }
      .aw-card { display: flex; flex-direction: column; align-items: center; gap: 7px; padding: 0; border: 0; border-radius: 0; background: transparent; color: var(--dsw-alias-label-primary, #1c1c1e); cursor: pointer; min-width: 0; transition: transform .12s ease; }
      .aw-card:hover { transform: translateY(-2px); }
      .aw-card:active { transform: translateY(0) scale(.94); }
      .aw-card-icon { position: relative; display: inline-flex; align-items: center; justify-content: center; width: 56px; height: 56px; }
      .aw-card-badge { position: absolute; top: -4px; right: -6px; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px; background: var(--dsw-alias-state-error-primary, #ff3b30); color: #ffffff; font-size: calc(var(--aw-fs) * 0.62); font-weight: 600; line-height: 18px; text-align: center; font-variant-numeric: tabular-nums; box-shadow: 0 0 0 2px var(--dsw-alias-bg-base, #f2f2f7); }
      .aw-card-caption { display: flex; flex-direction: column; align-items: center; gap: 0; min-width: 0; max-width: 100%; }
      .aw-card-label { font-size: calc(var(--aw-fs) * 0.72); font-weight: 500; letter-spacing: -.1px; text-align: center; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .aw-cat-tile { display: inline-flex; align-items: center; justify-content: center; flex: none; filter: drop-shadow(0 1px 2px rgba(0,0,0,.18)); }
      /* ---- The one shared tile template -------------------------------------
         Every category icon uses this neutral grey tile. It is built from the
         theme's own surface tokens (never pure white or pure black), so it
         blends into both the light and the dark panel and never fights a brand
         colour. A new icon only supplies a brand colour for the mark. */
      .aw-tile-fill { fill: var(--aw-tile-bg, rgba(120,120,128,.16)); }
      .aw-tile-rim { stroke: var(--aw-tile-rim, rgba(120,120,128,.30)); }
      body[data-ds-dark-theme] .aw-cat-tile {
        --aw-tile-bg: rgba(255,255,255,.10);
        --aw-tile-rim: rgba(255,255,255,.16);
      }
      /* The brand mark reads its colour from the per-icon --aw-mark variable.
         In dark mode the same hue is lightened so it stays legible on the dark
         tile: near-black logos (GitHub #181717) become visible grey and dark
         reds (Debian #A80030) become a readable pink-red. */
      .aw-mark { fill: var(--aw-mark-light, var(--aw-mark, #8E8E93)); }
      body[data-ds-dark-theme] .aw-mark { fill: var(--aw-mark-dark, var(--aw-mark, #8E8E93)); }
      .aw-cat-plain { display: inline-flex; align-items: center; justify-content: center; flex: none; }
      .aw-list { display: flex; flex-direction: column; gap: 8px; padding-top: 4px; }
      .aw-list-head { display: flex; align-items: center; gap: 10px; padding: 2px 2px 4px; }
      .aw-back { padding-left: 9px; padding-right: 13px; }
      .aw-list-title { display: inline-flex; align-items: center; gap: 7px; font-size: calc(var(--aw-fs) * 1.05); font-weight: 700; letter-spacing: -.35px; }
      .aw-list-count { margin-left: auto; font-size: calc(var(--aw-fs) * 0.76); color: var(--dsw-alias-label-secondary, #8e8e93); }
      /* The count pushes right; the new-article button follows it with a gap. */
      .aw-list-head .aw-tb { margin-left: 8px; flex: none; }
      .aw-search { width: 100%; border: 0; box-shadow: 0 0 0 .5px var(--aw-hairline); background: var(--aw-surface-2); color: var(--dsw-alias-label-primary, #1c1c1e); border-radius: 10px; padding: 9px 13px; font-size: calc(var(--aw-fs) * 0.86); outline: none; transition: box-shadow .15s ease; }
      .aw-search::placeholder { color: var(--dsw-alias-label-tertiary, #a1a1a6); }
      .aw-search:focus { box-shadow: 0 0 0 3px var(--dsw-alias-appearance-selected-fill, rgba(0,122,255,.18)), 0 0 0 .5px var(--aw-blue); }
      .aw-searchbar { position: sticky; top: 0; z-index: 20; display: flex; align-items: center; gap: 8px; padding: 0 22px 12px; background: var(--dsw-alias-bg-base, #f2f2f7); }
      .aw-searchbar .aw-search { flex: 1; }
      .aw-clear { flex: none; border: 0; background: var(--aw-surface-2); color: var(--dsw-alias-label-secondary, #8e8e93); width: 28px; height: 28px; border-radius: 50%; font-size: 11px; line-height: 1; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
      .aw-clear:hover { opacity: .8; }
      .aw-row-head { display: flex; align-items: center; gap: 7px; min-width: 0; }
      .aw-row-cat { font-size: calc(var(--aw-fs) * 0.72); color: var(--dsw-alias-label-secondary, #8e8e93); flex: none; }
      .aw-row-snippet { font-size: calc(var(--aw-fs) * 0.82); line-height: 1.55; color: var(--dsw-alias-label-secondary, #8e8e93); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      .aw-row { display: flex; flex-direction: column; gap: 5px; width: 100%; text-align: left; border: 0; border-radius: 12px; padding: 12px 14px; cursor: pointer; background: var(--aw-surface); color: var(--dsw-alias-label-primary, #1c1c1e); transition: background .12s ease; box-shadow: 0 0 0 .5px var(--aw-hairline); }
      .aw-row:hover { background: var(--aw-surface-2); }
      .aw-row-title { font-size: calc(var(--aw-fs) * 0.98); font-weight: 590; line-height: 1.42; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; letter-spacing: -.2px; }
      .aw-row-summary { font-size: calc(var(--aw-fs) * 0.82); line-height: 1.5; color: var(--dsw-alias-label-secondary, #8e8e93); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; letter-spacing: -.1px; }
      .aw-row-date { margin-left: auto; flex: none; font-size: calc(var(--aw-fs) * 0.7); font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-tertiary, #a1a1a6); letter-spacing: .2px; }
      /* Row wrapper: the row itself is a button, so the pin control has to be a
         sibling rather than a child (no nested buttons). */
      .aw-row-wrap { position: relative; }
      .aw-row-wrap .aw-row { padding-right: 42px; }
      .aw-pin-btn {
        position: absolute; top: 8px; right: 8px; z-index: 2;
        display: inline-flex; align-items: center; justify-content: center;
        width: 26px; height: 26px; padding: 0; border: 0; border-radius: 7px;
        color: var(--dsw-alias-label-tertiary, #a1a1a6);
        background: transparent; cursor: pointer; opacity: 0;
        transition: opacity .12s ease, color .12s ease, background .12s ease;
      }
      .aw-row-wrap:hover .aw-pin-btn { opacity: 1; }
      .aw-pin-btn:hover { color: var(--aw-blue); background: var(--aw-surface-2); }
      .aw-pin-btn.on { opacity: 1; color: var(--aw-blue); }
      .aw-pin-mark { display: inline-flex; flex: none; color: var(--aw-blue); }
      .aw-row-wrap.pinned .aw-row { box-shadow: 0 0 0 1px var(--aw-blue) inset, 0 0 0 .5px var(--aw-hairline); }
      .aw-empty { padding: 52px 20px; text-align: center; color: var(--dsw-alias-label-secondary, #8e8e93); font-size: calc(var(--aw-fs) * 0.9); line-height: 1.8; }
      .aw-modal-mask { position: fixed; inset: 0; background: var(--dsw-alias-bg-mask-3, rgba(0,0,0,.28)); display: flex; align-items: center; justify-content: center; z-index: 3000; padding: 24px; }
      .aw-modal { width: min(760px, 100%); max-height: min(88vh, 900px); display: flex; flex-direction: column; background: var(--dsw-alias-bg-overlay, #ffffff); color: var(--dsw-alias-label-primary, #1c1c1e); border: 0; border-radius: 16px; box-shadow: 0 24px 70px rgba(0,0,0,.22), 0 0 0 .5px var(--aw-hairline); overflow: hidden; }
      .aw-modal-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 18px 22px 13px; border-bottom: .5px solid var(--aw-hairline); }
      .aw-modal-title { font-size: calc(var(--aw-fs) * 1.06); font-weight: 700; margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; letter-spacing: -.35px; }
      .aw-icon-btn { border: 0; background: var(--aw-surface-2); color: var(--dsw-alias-label-secondary, #8e8e93); border-radius: 50%; width: 26px; height: 26px; font-size: 12px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; flex: none; transition: background .12s ease, transform .12s ease; }
      .aw-icon-btn:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(120,120,128,.18)); }
      .aw-icon-btn:active { transform: scale(.94); }
      .aw-modal-body { padding: 18px 22px; overflow-y: auto; display: flex; flex-direction: column; gap: 14px; }
      .aw-label { display: block; font-size: calc(var(--aw-fs) * 0.78); font-weight: 600; color: var(--dsw-alias-label-secondary, #8e8e93); margin-bottom: 7px; }
      .aw-input, .aw-textarea, .aw-select { width: 100%; border: 0; box-shadow: 0 0 0 .5px var(--aw-hairline); background: var(--aw-surface); color: var(--dsw-alias-label-primary, #1c1c1e); border-radius: 10px; padding: 10px 12px; font-size: calc(var(--aw-fs) * 0.86); outline: none; }
      .aw-select { cursor: pointer; }
      .aw-select option { background: var(--dsw-alias-bg-overlay, #ffffff); color: var(--dsw-alias-label-primary, #1c1c1e); }
      .aw-input:focus, .aw-textarea:focus, .aw-select:focus { box-shadow: 0 0 0 3px var(--dsw-alias-appearance-selected-fill, rgba(0,122,255,.18)), 0 0 0 .5px var(--aw-blue); }
      .aw-textarea { min-height: 240px; resize: vertical; line-height: 1.7; font-family: 'SF Mono', Menlo, Consolas, monospace; }
      .aw-hint { font-size: calc(var(--aw-fs) * 0.76); color: var(--dsw-alias-label-secondary, #8e8e93); line-height: 1.6; }
      .aw-footer { display: flex; align-items: center; gap: 9px; padding: 13px 22px; border-top: .5px solid var(--aw-hairline); flex-wrap: wrap; }
      /* Footer: always two rows. Row 1 is the file info (one line, truncating),
         row 2 is the button group, flush right. A single flex row cannot work
         here because the absolute path alone is wider than the space the
         buttons leave. */
      .aw-footer-stacked { flex-direction: column; align-items: stretch; gap: 9px; }
      .aw-foot-meta { display: flex; align-items: center; gap: 8px; min-width: 0; width: 100%; }
      .aw-foot-cat { display: inline-flex; align-items: center; gap: 6px; flex: none; }
      .aw-foot-file { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .aw-foot-actions { display: flex; align-items: center; gap: 9px; flex: none; margin-left: auto; }
      .aw-btn {
        border: 0; box-shadow: 0 0 0 .5px var(--aw-hairline), 0 .5px 1px rgba(0,0,0,.06);
        background: var(--aw-surface); color: var(--dsw-alias-label-primary, #1c1c1e);
        border-radius: 8px; padding: 7px 15px;
        font-size: calc(var(--aw-fs) * 0.82); font-weight: 500; letter-spacing: -.15px;
        cursor: pointer; transition: filter .12s ease, transform .12s ease;
      }
      .aw-btn:hover { filter: brightness(.97); }
      .aw-btn:active { transform: scale(.975); }
      .aw-btn.primary {
        background: var(--aw-blue); color: var(--aw-on-blue);
        box-shadow: 0 1px 1.5px rgba(0,0,0,.14), inset 0 .5px 0 rgba(255,255,255,.34);
      }
      .aw-btn.primary:hover { filter: brightness(1.06); }
      .aw-btn.danger { background: var(--dsw-alias-state-error-primary, #ff3b30); color: #ffffff; box-shadow: 0 1px 1.5px rgba(0,0,0,.14), inset 0 .5px 0 rgba(255,255,255,.28); }
      .aw-btn.aw-pin-toggle.on { color: var(--aw-blue); box-shadow: 0 0 0 1px var(--aw-blue) inset, 0 1px 1.5px rgba(0,0,0,.10); }
      .aw-check { display: inline-flex; align-items: center; gap: 8px; font-size: calc(var(--aw-fs) * 0.86); color: var(--dsw-alias-label-primary, #1c1c1e); cursor: pointer; user-select: none; }
      .aw-check input { width: 15px; height: 15px; margin: 0; accent-color: var(--aw-blue); cursor: pointer; }
      body[data-ds-dark-theme] .aw-btn.danger { color: #1a1a1a; }
      .aw-spacer { flex: 1; }
      .aw-error { font-size: calc(var(--aw-fs) * 0.82); color: var(--dsw-alias-state-error-primary, #ff3b30); }
      .aw-meta { display: flex; gap: 9px; align-items: center; flex-wrap: wrap; font-size: calc(var(--aw-fs) * 0.78); color: var(--dsw-alias-label-secondary, #8e8e93); }
      .aw-path { font-family: 'SF Mono', Menlo, Consolas, monospace; font-size: calc(var(--aw-fs) * 0.7); opacity: .8; word-break: break-all; }
      .aw-markdown { font-size: calc(var(--aw-fs) * 0.9); line-height: 1.82; color: var(--dsw-alias-label-primary, #1c1c1e); }
      .aw-markdown > *:first-child { margin-top: 0; }
      .aw-markdown > *:last-child { margin-bottom: 0; }
      .aw-md-heading { margin: 24px 0 10px; font-weight: 700; letter-spacing: -.2px; }
      .aw-md-img { max-width: 100%; height: auto; border-radius: 8px; display: block; margin: 10px 0; }
      .aw-md-missing-img { font-size: 0.86em; color: var(--dsw-alias-label-secondary, #8e8e93); background: var(--aw-surface-2); padding: 1px 6px; border-radius: 4px; }
      h2.aw-md-heading { font-size: calc(var(--aw-fs) * 1.34); }
      h3.aw-md-heading { font-size: calc(var(--aw-fs) * 1.14); }
      h4.aw-md-heading { font-size: calc(var(--aw-fs) * 1.02); }
      h5.aw-md-heading, h6.aw-md-heading { font-size: calc(var(--aw-fs) * 0.94); }
      .aw-md-p { margin: 11px 0; }
      .aw-md-list { margin: 11px 0; padding-left: 26px; }
      .aw-md-list li { margin: 6px 0; }
      .aw-md-quote { margin: 13px 0; padding: 10px 16px; border-left: 3px solid var(--dsw-alias-border-l2, rgba(0,0,0,.18)); color: var(--dsw-alias-label-secondary, #8e8e93); background: var(--dsw-alias-bg-layer-2, rgba(118,118,128,.08)); border-radius: 0 8px 8px 0; }
      .aw-md-rule { border: 0; border-top: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.10)); margin: 22px 0; }
      .aw-table-wrap { overflow-x: auto; margin: 13px 0; }
      .aw-md-table { border-collapse: collapse; width: 100%; font-size: calc(var(--aw-fs) * 0.82); }
      .aw-md-table th, .aw-md-table td { border: .5px solid var(--aw-hairline); padding: 8px 12px; text-align: left; vertical-align: top; }
      .aw-md-table th { background: var(--dsw-alias-bg-layer-2, rgba(118,118,128,.10)); font-weight: 600; }
      .aw-code-inline { font-family: 'SF Mono', Menlo, Consolas, monospace; font-size: calc(var(--aw-fs) * 0.82); padding: 1px 5px; border-radius: 5px; background: var(--dsw-alias-markdown-inline-code, var(--dsw-alias-bg-layer-2, rgba(118,118,128,.14))); }
      .aw-code-block { margin: 13px 0; padding: 13px 16px; overflow-x: auto; border-radius: 11px; background: var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-2, rgba(118,118,128,.12))); border: 1px solid var(--dsw-alias-border-l1, rgba(0,0,0,.08)); }
      /* Code block + floating copy button.
         The outer .aw-code-view owns clipping AND horizontal scrolling, so the
         collapsed box never grows its own vertical scrollbar. The inner <pre>
         must not scroll, otherwise the fade would sit on top of a scrollable
         region and the user could scroll "inside" the collapsed preview. */
      .aw-code-wrap { position: relative; margin: 13px 0; }
      .aw-code-view { overflow-x: auto; overflow-y: hidden; border-radius: 11px; }
      .aw-code-view.aw-code-view-collapsed { position: relative; }
      .aw-code-view.aw-code-view-collapsed::after {
        content: ''; position: absolute; left: 0; right: 0; bottom: 0; height: 56px;
        background: linear-gradient(to bottom, transparent, var(--dsw-alias-markdown-code-block, var(--dsw-alias-bg-layer-2, rgba(118,118,128,.12))));
        pointer-events: none;
      }
      .aw-code-view .aw-code-block { margin: 0; border: 0; border-radius: 0; overflow: visible; }
      .aw-copy {
        position: absolute; top: 8px; right: 8px; z-index: 2;
        display: inline-flex; align-items: center; justify-content: center;
        height: 24px; padding: 0 9px; border: 0; border-radius: 6px;
        font-size: calc(var(--aw-fs) * 0.68); font-weight: 500; line-height: 1;
        color: var(--dsw-alias-label-secondary, #8e8e93);
        background: var(--aw-surface, #ffffff);
        box-shadow: 0 0 0 .5px var(--aw-hairline), 0 1px 2px rgba(0,0,0,.10);
        cursor: pointer; opacity: .82; transition: opacity .12s ease, color .12s ease, transform .12s ease;
      }
      .aw-code-wrap:hover .aw-copy { opacity: 1; }
      .aw-copy:hover { color: var(--aw-blue); }
      .aw-copy:active { transform: scale(.95); }
      .aw-copy.done { color: var(--dsw-alias-state-success-primary, #34c759); opacity: 1; }
      .aw-code-expand {
        display: block; width: 100%; margin-top: -1px; padding: 8px 12px;
        border: .5px solid var(--aw-hairline); border-top: 0;
        border-radius: 0 0 11px 11px;
        background: var(--aw-surface);
        color: var(--dsw-alias-label-secondary, #8e8e93);
        font-size: calc(var(--aw-fs) * 0.72); line-height: 1.3;
        cursor: pointer;
      }
      .aw-code-expand:hover { color: var(--aw-blue); background: var(--aw-surface-2); }
      .aw-code-block code { font-family: 'SF Mono', Menlo, Consolas, monospace; font-size: calc(var(--aw-fs) * 0.82); line-height: 1.65; white-space: pre; }
      .aw-markdown a { color: var(--dsw-alias-link, var(--aw-blue)); text-decoration: none; }
      .aw-markdown a:hover { text-decoration: underline; }
      .aw-cat-emoji { display: inline-flex; align-items: center; justify-content: center; }
      /* Icon picker in the "new category" dialog */
      .aw-icon-picker { display: grid; grid-template-columns: repeat(auto-fill, 44px); gap: 8px; justify-content: start; padding: 2px 0; }
      .aw-icon-opt { display: inline-flex; align-items: center; justify-content: center; width: 44px; height: 44px; padding: 0; border: 0; border-radius: 10px; background: transparent; cursor: pointer; transition: background .12s ease, box-shadow .12s ease; }
      .aw-icon-opt:hover { background: var(--aw-surface-2); }
      .aw-icon-opt.selected { background: var(--dsw-alias-appearance-selected-fill, rgba(0,122,255,.14)); box-shadow: 0 0 0 2px var(--aw-blue); }
      /* "New category" tile — same neutral template, dashed rim to read as a slot */
      .aw-add-tile { border-radius: 22.5%; color: var(--dsw-alias-label-secondary, #8e8e93); border: 1.5px dashed var(--aw-tile-rim, rgba(120,120,128,.42)); background: transparent; }
      .aw-card-add:hover .aw-add-tile { color: var(--aw-blue); border-color: var(--aw-blue); }
      .aw-card-add .aw-card-label { color: var(--dsw-alias-label-secondary, #8e8e93); }
    `

    /* ------------------------------------------------------------------ */
    /* Components                                                          */
    /* ------------------------------------------------------------------ */

    function Modal({ title, onClose, children, footer, busy, footerStacked }) {
      // `onClose` is a fresh arrow function on every parent render. Keeping it in
      // a ref means the global keydown listener is attached once instead of
      // being torn down and re-added on every keystroke in the panel.
      const closeRef = useRef(onClose)
      closeRef.current = onClose
      useEffect(() => {
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          // The dialog owns Escape while it is open. Without this the host's
          // global shortcut handler (close panel / stop the reply) also fired on
          // the same bubbling event, so one keypress did two things.
          event.stopPropagation()
          if (!busy) closeRef.current()
        }
        // Capture phase: this runs before any bubble-phase listener on
        // document/body, so the host never sees the Escape that closed a dialog.
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [busy])
      return h('div', { className: 'aw-modal-mask', onMouseDown: (e) => { if (e.target === e.currentTarget && !busy) onClose() } },
        h('div', { className: 'aw-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
          h('div', { className: 'aw-modal-head' },
            h('h2', { className: 'aw-modal-title' }, title),
            h('button', { className: 'aw-icon-btn', type: 'button', title: '关闭', disabled: busy, onClick: () => { if (!busy) onClose() } }, '✕')),
          h('div', { className: 'aw-modal-body' }, children),
          footer ? h('div', { className: `aw-footer${footerStacked ? ' aw-footer-stacked' : ''}` }, footer) : null))
    }

    /**
     * Create a category from the panel. The number is assigned by the host and
     * is permanent — this dialog only collects the presentation fields.
     */
    function CategoryComposer({ library, onClose, onCreated }) {
      const [label, setLabel] = useState('')
      const [icon, setIcon] = useState('folder')
      const [keywords, setKeywords] = useState('')
      const [saving, setSaving] = useState(false)
      const [error, setError] = useState('')

      const submit = async () => {
        if (!label.trim() || saving) return
        setSaving(true)
        setError('')
        const result = await call('addCategory', {
          label: label.trim(),
          icon,
          keywords: keywords.split(/[,，\s]+/).map(t => t.trim()).filter(Boolean),
        })
        setSaving(false)
        if (result?.ok) onCreated(result)
        else setError(result?.error || '创建失败')
      }

      return h(Modal, {
        title: '新建分类',
        onClose,
        busy: saving,
        footer: [
          h('span', { className: 'aw-hint' }, '编号由系统分配，永久不变；名称和图标以后随时可改'),
          h('span', { className: 'aw-spacer' }),
          h('button', { className: 'aw-btn', type: 'button', disabled: saving, onClick: () => { if (!saving) onClose() } }, '取消'),
          h('button', { className: 'aw-btn primary', type: 'button', disabled: saving || !label.trim(), onClick: submit }, saving ? '创建中…' : '创建'),
        ],
      },
        h('div', null,
          h('label', { className: 'aw-label' }, '分类名称'),
          h('input', {
            className: 'aw-input', value: label, placeholder: '例如：网络、数据库、容器',
            onChange: e => setLabel(e.target.value),
            onKeyDown: e => { if (e.key === 'Enter') submit() },
          })),
        h('div', null,
          h('label', { className: 'aw-label' }, '图标'),
          h('div', { className: 'aw-icon-picker' },
            /* Uploaded icons first — they are the ones the user added on purpose. */
            Object.keys(library || {}).map(key => h('button', {
              key: 'up-' + key,
              type: 'button',
              className: `aw-icon-opt${icon === key ? ' selected' : ''}`,
              title: `${key}（已上传）`,
              onClick: () => setIcon(key),
            }, h(CategoryIcon, { icon: key, size: 30, library }))),
            Object.keys(ICONS).map(key => h('button', {
              key,
              type: 'button',
              className: `aw-icon-opt${icon === key ? ' selected' : ''}`,
              title: key,
              onClick: () => setIcon(key),
            }, h(CategoryIcon, { icon: key, size: 30, library }))))),
        h('div', null,
          h('label', { className: 'aw-label' }, '自动归类关键词（可选，逗号分隔）'),
          h('input', {
            className: 'aw-input', value: keywords, placeholder: 'bgp, ospf, vlan',
            onChange: e => setKeywords(e.target.value),
          })),
        error ? h('div', { className: 'aw-error' }, error) : null)
    }

    function Composer({ categories, defaultCategory, onClose, onSaved }) {
      const [title, setTitle] = useState('')
      const [content, setContent] = useState('')
      const [tags, setTags] = useState('')
      const [category, setCategory] = useState(defaultCategory || '')
      const [saving, setSaving] = useState(false)
      const [error, setError] = useState('')
      const submit = async () => {
        if (!content.trim() || saving) return
        setSaving(true)
        setError('')
        const result = await call('save', {
          title: title.trim(),
          content: content.trim(),
          category: category || undefined,
          tags: tags.split(/[,，\s]+/).map(t => t.trim()).filter(Boolean),
        })
        setSaving(false)
        if (result?.ok) onSaved(result)
        else setError(result?.error || '保存失败')
      }
      return h(Modal, {
        title: '新建 Wiki 条目',
        onClose,
        busy: saving,
        footer: [
          h('span', { className: 'aw-hint' }, category ? '保存到所选分类' : '不选分类时按关键词自动归类，分不进去的放归档'),
          h('span', { className: 'aw-spacer' }),
          h('button', { className: 'aw-btn', type: 'button', disabled: saving, onClick: () => { if (!saving) onClose() } }, '取消'),
          h('button', { className: 'aw-btn primary', type: 'button', disabled: saving || !content.trim(), onClick: submit }, saving ? '保存中…' : '保存'),
        ],
      },
        h('div', null,
          h('label', { className: 'aw-label' }, '标题（留空则自动提取）'),
          h('input', { className: 'aw-input', value: title, placeholder: '例如：记忆维护 SOP', onChange: e => setTitle(e.target.value) })),
        h('div', null,
          h('label', { className: 'aw-label' }, '分类'),
          h('select', { className: 'aw-select', value: category, onChange: e => setCategory(e.target.value) },
            h('option', { value: '' }, '自动归类'),
            categories.map(item => h('option', { key: item.key, value: item.key }, `${item.label}（${item.count ?? 0}）`)))),
        h('div', null,
          h('label', { className: 'aw-label' }, '正文（Markdown）'),
          h('textarea', { className: 'aw-textarea', value: content, placeholder: '把知识、结论、方案或资料贴在这里…', onChange: e => setContent(e.target.value) })),
        h('div', null,
          h('label', { className: 'aw-label' }, '标签（可选，逗号分隔）'),
          h('input', { className: 'aw-input', value: tags, placeholder: 'DSH, 规范, 运维', onChange: e => setTags(e.target.value) })),
        error ? h('div', { className: 'aw-error' }, error) : null)
    }

    /**
     * Read-only body renderer. Owns ONLY `{ body, loading, error }` and re-pulls
     * when `articleId` or `version` (article `rev` hash) changes.
     * `override` lets a just-saved edit paint immediately without waiting for SSE.
     */
    function ArticleReader({ articleId, version, overrideBody }) {
      const [state, setState] = useState({ body: '', loading: true, error: '' })
      useEffect(() => {
        let alive = true
        setState({ body: '', loading: true, error: '' })
        call('get', { id: articleId }).then((res) => {
          if (!alive) return
          if (res?.ok && res.article) setState({ body: String(res.article.body || ''), loading: false, error: '' })
          else setState({ body: '', loading: false, error: res?.error || '读取正文失败' })
        }).catch((err) => { if (alive) setState({ body: '', loading: false, error: String(err?.message || err) }) })
        return () => { alive = false }
      }, [articleId, version])

      if (overrideBody !== undefined && overrideBody !== null) return h(Markdown, { text: overrideBody })
      if (state.loading) return h('div', { className: 'aw-empty' }, '读取正文…')
      if (state.error) return h('div', { className: 'aw-error' }, state.error)
      return h(Markdown, { text: state.body })
    }

    /**
     * Edit form mounted ONLY when the user enters edit mode (`key` remounts on
     * conflict reload). Initial `draft` + `baseRev` are seeded ONCE from `base`
     * (fetched by `beginEdit`), and background SSE updates NEVER touch it.
     * Reports save result back through `onSaved(result, freshBody)` and cancel
     * through `onCancel()`.
     */
    function ArticleEditor({ base, categories, onCancel, onSaved }) {
      const [draft, setDraft] = useState(() => ({
        title: base.title || '',
        tags: (base.tags || []).join(', '),
        category: base.category || '',
        pinned: Boolean(base.pinned),
        content: String(base.body || ''),
      }))
      const [baseRev, setBaseRev] = useState(base.rev || '')
      const [conflict, setConflict] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const patchDraft = (patch) => setDraft(current => ({ ...current, ...patch }))

      const save = async (forceOverwrite = false) => {
        if (busy) return
        setBusy(true)
        setError('')
        const savedContent = draft.content.trim()
        const result = await call('update', {
          id: base.id,
          title: draft.title.trim(),
          content: savedContent,
          category: draft.category,
          pinned: draft.pinned,
          tags: draft.tags.split(/[,，\s]+/).map(t => t.trim()).filter(Boolean),
          ...(baseRev ? { baseRev: forceOverwrite ? (conflict?.article?.rev || baseRev) : baseRev } : {}),
        })
        setBusy(false)
        if (result?.conflict) {
          setConflict(result)
          setError(result.error || '文章已被修改')
          return
        }
        if (result?.ok) {
          onSaved(result, savedContent)
        } else {
          setError(result?.error || '更新失败')
        }
      }

      return h('div', null,
        h('label', { className: 'aw-label' }, '标题'),
        h('input', { className: 'aw-input', value: draft.title, onChange: e => patchDraft({ title: e.target.value }) }),
        h('label', { className: 'aw-label', style: { marginTop: 13 } }, '归属分类'),
        h('select', { className: 'aw-select', value: draft.category, onChange: e => patchDraft({ category: e.target.value }) },
          categories.map(item => h('option', { key: item.key, value: item.key }, item.label))),
        h('label', { className: 'aw-label', style: { marginTop: 13 } }, '标签（逗号分隔）'),
        h('input', { className: 'aw-input', value: draft.tags, onChange: e => patchDraft({ tags: e.target.value }) }),
        h('label', { className: 'aw-check', style: { marginTop: 13 } },
          h('input', { type: 'checkbox', checked: draft.pinned, onChange: e => patchDraft({ pinned: e.target.checked }) }),
          h('span', null, '置顶到本分类最前')),
        h('label', { className: 'aw-label', style: { marginTop: 13 } }, '正文（Markdown）'),
        h('textarea', { className: 'aw-textarea', value: draft.content, onChange: e => patchDraft({ content: e.target.value }) }),
        error ? h('div', { className: 'aw-error', style: { marginTop: 10 } }, error) : null,
        conflict ? h('div', { className: 'aw-error', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('span', null, '磁盘上的文章已被更新：'),
          h('button', {
            className: 'aw-btn', type: 'button', disabled: busy,
            onClick: () => {
              const fresh = conflict.article
              if (!fresh) return
              // In-place reset from the conflict's latest article; baseRev advances so the next save targets the fresh revision.
              setDraft({
                title: fresh.title || '', tags: (fresh.tags || []).join(', '),
                category: fresh.category || '', pinned: Boolean(fresh.pinned), content: fresh.body || '',
              })
              setBaseRev(fresh.rev || '')
              setConflict(null)
              setError('')
            },
          }, '加载最新版本'),
          h('button', {
            className: 'aw-btn danger', type: 'button', disabled: busy,
            onClick: () => save(true),
          }, '仍用我的草稿覆盖')) : null,
        // Local save/cancel action bar inside the editor (so Editor owns busy/draft lifecycle 100%)
        h('div', { className: 'aw-foot-actions', style: { marginTop: 14 } },
          h('button', { className: 'aw-btn', type: 'button', disabled: busy, onClick: onCancel }, '取消'),
          h('button', { className: 'aw-btn primary', type: 'button', disabled: busy, onClick: () => save(false) }, busy ? '保存中…' : '保存')))
    }

    /**
     * Modal shell for one article. Holds ONLY cross-mode shell state:
     * `editSession` (`null` when reading, `{ base }` while editing — remount of
     * `ArticleEditor` is keyed by `${base.id}:${base.rev}`), `confirming`, `busy`,
     * and `overrideBody` (immediate post-save body display).
     */
    function ArticleView({ article, categories, library, revision, onClose, onUpdated, onDeleted }) {
      const [editSession, setEditSession] = useState(null)
      const [overrideBody, setOverrideBody] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [confirming, setConfirming] = useState(false)
      const editing = Boolean(editSession)
      const meta = categories.find(item => item.key === article.category) || { label: article.categoryLabel || article.category, icon: 'folder' }
      // Any server snapshot revision bump clears overrideBody so SSE truth wins next tick.
      useEffect(() => { setOverrideBody(null) }, [revision])

      const beginEdit = async () => {
        if (busy) return
        setBusy(true)
        setError('')
        const res = await call('get', { id: article.id })
        setBusy(false)
        if (!res?.ok || !res.article) {
          setError(res?.error || '正文已变化，但刷新最新内容失败，请重试')
          return
        }
        setOverrideBody(null)
        setEditSession({ base: res.article })
      }
      const remove = async () => {
        setBusy(true)
        const result = await call('remove', { id: article.id })
        setBusy(false)
        if (result?.ok) { setConfirming(false); onDeleted(article.id) }
        else setError(result?.error || '删除失败')
      }
      const handleSaved = async (result, savedContent) => {
        setEditSession(null)
        setOverrideBody(savedContent)
        setError('')
        await onUpdated(result)
      }

      return h(Modal, {
        title: editing ? '编辑条目' : article.title,
        onClose,
        busy,
        footerStacked: true,
        footer: [
          h('div', { className: 'aw-foot-meta' },
            h('span', { className: 'aw-foot-cat' },
              h(CategoryIcon, { icon: meta.icon, size: 20, plain: true, library }),
              meta.label),
            article.date ? h('span', { className: 'aw-path', style: { flex: 'none' } }, formatDate(article.date)) : null,
            article.path ? h('span', { className: 'aw-path aw-foot-file', title: article.path }, article.path) : null),
          !editing ? h('div', { className: 'aw-foot-actions' },
            h('button', {
              className: `aw-btn aw-pin-toggle${article.pinned ? ' on' : ''}`,
              type: 'button',
              disabled: busy,
              title: article.pinned ? '取消置顶' : '置顶到本分类最前',
              onClick: async () => {
                setBusy(true)
                const result = await call('setPinned', { id: article.id, pinned: !article.pinned })
                setBusy(false)
                if (result?.ok) onUpdated(result)
                else setError(result?.error || '置顶失败')
              },
            }, article.pinned ? '已置顶' : '置顶'),
            h('button', { className: 'aw-btn', type: 'button', disabled: busy, onClick: beginEdit }, '编辑'),
            confirming
              ? h('button', { className: 'aw-btn danger', type: 'button', disabled: busy, onClick: remove }, busy ? '删除中…' : '确认删除')
              : h('button', { className: 'aw-btn', type: 'button', disabled: busy, onClick: () => setConfirming(true) }, '删除'),
            confirming
              ? h('button', { className: 'aw-btn', type: 'button', disabled: busy, onClick: () => setConfirming(false) }, '取消')
              : null,
            h('button', { className: 'aw-btn primary', type: 'button', onClick: onClose }, '完成')) : null,
        ],
      },
        h('div', { className: 'aw-meta' },
          (article.tags || []).map(tag => h('span', { className: 'aw-path', key: tag }, `#${tag}`))),
        confirming ? h('div', { className: 'aw-error' }, `删除后无法恢复。确定删除「${article.title}」？`) : null,
        error ? h('div', { className: 'aw-error' }, error) : null,
        editSession
          ? h(ArticleEditor, {
              key: `${editSession.base.id}:${editSession.base.rev || ''}`,
              base: editSession.base,
              categories,
              onCancel: () => { setEditSession(null); setOverrideBody(null); setError('') },
              onSaved: handleSaved,
            })
          : h(ArticleReader, { articleId: article.id, version: article.rev || '', overrideBody }))
    }

    function WikiPanel() {
      const [snapshot, setSnapshot] = useState({ articles: [], categories: [], total: 0 })
      const [loading, setLoading] = useState(true)
      const [query, setQuery] = useState('')
      const [openCategory, setOpenCategory] = useState('')
      const [activeId, setActiveId] = useState(null)
      const [composerOpen, setComposerOpen] = useState(false)
      const [categoryComposerOpen, setCategoryComposerOpen] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      // Notice clears on next navigation / action / click on the banner (NO setTimeout auto-dismiss timer).

      // Single snapshot-commit function shared by SSE push and `refreshNow()`.
      // `revision` monotonicity is only enforced WITHIN the same `instanceId`: after a Host/plugin
      // reload a fresh instance starts at revision 0 and MUST still be accepted.
      const applySnap = React.useCallback((snap) => {
        if (!snap || !Array.isArray(snap.articles)) {
          setLoading(false)
          setError(snap?.error || '读取知识库失败')
          return false
        }
        setSnapshot((prev) => {
          const sameInstance = !prev?.instanceId || !snap.instanceId || prev.instanceId === snap.instanceId
          if (!sameInstance) return snap
          if (Number.isInteger(snap.revision) && Number.isInteger(prev?.revision) && snap.revision < prev.revision) return prev
          if (Number.isInteger(snap.revision) && prev?.revision === snap.revision) return prev
          return snap
        })
        setError('')
        setLoading(false)
        return true
      }, [])

      // Re-query search when the keyword changes OR any article's `(id, rev)` changes (add/remove/edit/move) —
      // computed via useMemo from primitive fields so it is a STABLE string (never triggers on category/icon-only bumps).
      const articlesRevSignature = useMemo(
        () => (snapshot.articles || []).map(a => `${a.id}:${a.rev || ''}`).join(','),
        [snapshot.articles],
      )
      useEffect(() => {
        // Pure server-push + event-driven fallback (ZERO setTimeout/setInterval timers):
        // on SSE error (while browser EventSource auto-reconnects), fetch one snapshot immediately
        // via a single-flight guard; also re-pull on window `focus` and browser `online`.
        let disposed = false
        let fallbackInFlight = false
        let es
        try {
          es = new EventSource('/api/wiki/stream')
        } catch (err) {
          setLoading(false)
          setError(String(err?.message || err || '无法建立实时连接'))
          call('snapshot').then((s) => { if (!disposed && s?.ok) applySnap(s) }).catch(() => {})
          return () => { disposed = true }
        }
        const pullSnapshotNow = () => {
          if (disposed || fallbackInFlight) return
          fallbackInFlight = true
          call('snapshot').then((s) => { if (!disposed && s?.ok) applySnap(s) })
            .catch(() => {})
            .finally(() => { fallbackInFlight = false })
        }
        es.onopen = () => {
          if (disposed) return
          setError('')
        }
        es.onerror = () => {
          if (disposed) return
          pullSnapshotNow()
        }
        window.addEventListener('focus', pullSnapshotNow)
        window.addEventListener('online', pullSnapshotNow)
        es.addEventListener('snapshot', (ev) => {
          try { applySnap(JSON.parse(ev.data)) } catch { /* malformed frame ignored */ }
        })
        return () => {
          disposed = true
          window.removeEventListener('focus', pullSnapshotNow)
          window.removeEventListener('online', pullSnapshotNow)
          es.close()
        }
      }, [applySnap])

      const categories = snapshot.categories || []
      const library = snapshot.icons || {}
      const currentCategory = categories.find(item => item.key === openCategory) || null
      const categoryLabel = (key) => (categories.find(item => item.key === key) || {}).label || key
      const categoryOf = (key) => categories.find(item => item.key === key) || null
      /** Every icon in the panel comes from the category's registry slot. */
      const categoryIcon = (key) => {
        const found = categoryOf(key)
        return found && found.icon ? found.icon : 'folder'
      }

      const needle = query.trim().toLowerCase()
      const searching = needle.length > 0

      const [searchResults, setSearchResults] = useState([])
      const [searchState, setSearchState] = useState({ loading: false, error: '' })
      // Search runs on the host over title, tags and full body (snapshot carries no bodies).
      useEffect(() => {
        if (!needle) {
          setSearchResults([])
          setSearchState({ loading: false, error: '' })
          return undefined
        }
        let alive = true
        // Drop previous query's hits immediately so stale results never show under a new keyword.
        setSearchResults([])
        setSearchState({ loading: true, error: '' })
        // Query immediately with NO debounce timer: `alive` flag ignores out-of-order responses from earlier queries.
        call('search', { query: needle, limit: 50 }).then((res) => {
          if (!alive) return
          if (!res?.ok) {
            setSearchState({ loading: false, error: res?.error || '搜索失败' })
            return
          }
          setSearchResults(res.articles || [])
          setSearchState({ loading: false, error: '' })
        }).catch((err) => {
          if (alive) setSearchState({ loading: false, error: String(err?.message || err) })
        })
        return () => { alive = false }
        // Re-query when keyword changes OR article `(id, rev)` set changes (catches external body edits too, NO timers).
      }, [needle, articlesRevSignature])
      // Also drop search hits whose article no longer exists in the live snapshot immediately (zero ghost rows).
      const liveArticleIds = useMemo(() => new Set((snapshot.articles || []).map(a => a.id)), [snapshot.articles])
      const visibleSearchResults = useMemo(
        () => (searchResults || []).filter(a => liveArticleIds.has(a.id)),
        [searchResults, liveArticleIds],
      )

      const visibleArticles = useMemo(() => {
        if (!openCategory) return []
        return (snapshot.articles || []).filter(item => item.category === openCategory)
      }, [snapshot.articles, openCategory])

      const activeArticle = useMemo(() => (snapshot.articles || []).find(item => item.id === activeId) || null, [snapshot.articles, activeId])

      // Read current snapshot after a mutation for immediate navigation.
      // Late replies from unmounted components are harmless (React 18 ignores
      // post-unmount setState), and `applySnap` never regresses revision.
      const refreshNow = () => {
        return call('snapshot').then((snap) => {
          if (!snap || !Array.isArray(snap.articles)) return undefined
          applySnap(snap)
          return snap
        }).catch((err) => {
          setError(String(err?.message || err))
          return undefined
        })
      }
      const saved = (result) => {
        setComposerOpen(false)
        setQuery('')
        const article = result?.article
        const meta = categories.find(item => item.key === article?.category)
        const action = result?.action === 'appended' ? '已追加到' : '已保存到'
        setNotice(meta ? `${action}「${meta.label}」` : '已保存')
        refreshNow().then(() => {
          if (article?.category) setOpenCategory(article.category)
          if (article?.id) setActiveId(article.id)
        })
      }
      const updated = (result) => {
        const article = result?.article
        setNotice('已保存修改')
        return refreshNow().then((snap) => {
          if (article?.id) {
            setActiveId(article.id)
            if (article.category) setOpenCategory(article.category)
          }
          return snap
        })
      }
      const deleted = () => { setActiveId(null); setNotice('已删除条目'); refreshNow() }
      const categoryCreated = (result) => {
        setCategoryComposerOpen(false)
        const cat = result?.category
        setNotice(cat ? `已新建分类「${cat.label}」（编号 ${cat.key}）` : '已新建分类')
        refreshNow()
      }

      /* Real categories as tiles, then one dashed "add" tile at the end. */
      const addTile = h('button', {
        key: '__add_category__',
        type: 'button',
        className: 'aw-card aw-card-add',
        onClick: () => setCategoryComposerOpen(true),
        title: '新建分类',
      },
        h('span', { className: 'aw-card-icon aw-add-tile' },
          h('svg', { width: 26, height: 26, viewBox: '0 0 24 24', 'aria-hidden': true, style: { display: 'block' } },
            h('path', { d: 'M12 5v14M5 12h14', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }))),
        h('span', { className: 'aw-card-caption' },
          h('span', { className: 'aw-card-label' }, '新建分类')))

      const categoryTiles = categories.map(item => h('button', {
        key: item.key,
        type: 'button',
        className: 'aw-card',
        onClick: () => { setOpenCategory(item.key); setQuery(''); setNotice('') },
        title: item.label,
      },
        h('span', { className: 'aw-card-icon' },
          h(CategoryIcon, { icon: item.icon, size: 56, library }),
          item.count ? h('span', { className: 'aw-card-badge' }, item.count > 99 ? '99+' : String(item.count)) : null),
        h('span', { className: 'aw-card-caption' },
          h('span', { className: 'aw-card-label' }, item.label))))

      const categoryCards = h('div', { className: 'aw-grid' },
        categories.length === 0 && loading
          ? h('div', { className: 'aw-empty' }, '正在读取知识库…')
          : [...categoryTiles, addTile])

      const articleList = h('div', { className: 'aw-list' },
        h('div', { className: 'aw-list-head' },
          h('button', {
            className: 'aw-tb secondary aw-back',
            type: 'button',
            onClick: () => { setOpenCategory(''); setQuery(''); setNotice('') },
            title: '返回分类列表',
            'aria-label': '返回分类列表',
          },
            h('svg', { width: 12, height: 12, viewBox: '0 0 16 16', 'aria-hidden': true, style: { display: 'block' } },
              h('path', {
                d: 'M10 3.25 5.25 8 10 12.75',
                fill: 'none', stroke: 'currentColor', strokeWidth: 2,
                strokeLinecap: 'round', strokeLinejoin: 'round',
              })),
            h('span', null, '返回')),
          h('span', { className: 'aw-list-title' },
            // Title text is ~18px; the mark sits a little above that so the pair
            // reads as icon + label rather than a dot beside a word.
            currentCategory ? h(CategoryIcon, { icon: currentCategory.icon, size: 24, plain: true, library }) : null,
            currentCategory ? currentCategory.label : '全部'),
          h('span', { className: 'aw-list-count' }, `${visibleArticles.length} 篇`),
          h('button', {
            className: 'aw-tb primary',
            type: 'button',
            onClick: () => setComposerOpen(true),
            title: '在这个分类里新建文章',
          },
            h('svg', { width: 11, height: 11, viewBox: '0 0 16 16', 'aria-hidden': true, style: { display: 'block' } },
              h('path', { d: 'M8 2.9v10.2M2.9 8h10.2', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' })),
            h('span', null, '新建文章'))),
        visibleArticles.length === 0
          ? h('div', { className: 'aw-empty' },
              '这个分类还没有条目',
              h('br'),
              h('span', { className: 'aw-hint' }, '点上方「新建文章」，或在对话里跟 AI 说「记到 wiki」'))
          : visibleArticles.map(item => h('div', {
              key: item.id,
              className: `aw-row-wrap${item.pinned ? ' pinned' : ''}`,
            },
              h('button', {
                type: 'button',
                className: 'aw-row',
                onClick: () => setActiveId(item.id),
              },
                h('span', { className: 'aw-row-head' },
                  item.pinned ? h('span', { className: 'aw-pin-mark', title: '已置顶', 'aria-label': '已置顶' },
                    h('svg', { width: 11, height: 11, viewBox: '0 0 16 16', 'aria-hidden': true, style: { display: 'block' } },
                      h('path', {
                        d: 'M9.5 1.8 14.2 6.5l-1.5 1.5-.7-.7-2.8 2.8.2 2.2-1.2 1.2-3-3-2.5 2.5-.8-.8 2.5-2.5-3-3 1.2-1.2 2.2.2 2.8-2.8-.7-.7 1.5-1.5Z',
                        fill: 'currentColor',
                      }))) : null,
                  h('span', { className: 'aw-row-title' }, item.title),
                  h('span', { className: 'aw-row-date' }, formatDate(item.date))),
                item.summary ? h('span', { className: 'aw-row-summary' }, item.summary) : null),
              h('button', {
                type: 'button',
                className: `aw-pin-btn${item.pinned ? ' on' : ''}`,
                title: item.pinned ? '取消置顶' : '置顶',
                'aria-label': item.pinned ? '取消置顶' : '置顶',
                onClick: async (event) => {
                  event.stopPropagation()
                  const result = await call('setPinned', { id: item.id, pinned: !item.pinned })
                  if (result?.ok) refreshNow()
                  else setError(result?.error || '置顶失败')
                },
              },
                h('svg', { width: 13, height: 13, viewBox: '0 0 16 16', 'aria-hidden': true, style: { display: 'block' } },
                  h('path', {
                    d: 'M9.5 1.8 14.2 6.5l-1.5 1.5-.7-.7-2.8 2.8.2 2.2-1.2 1.2-3-3-2.5 2.5-.8-.8 2.5-2.5-3-3 1.2-1.2 2.2.2 2.8-2.8-.7-.7 1.5-1.5Z',
                    fill: 'currentColor',
                  }))))))

      /* Search results span every category and every note body. */
      const searchPanel = h('div', { className: 'aw-list' },
        h('div', { className: 'aw-list-head' },
          h('span', { className: 'aw-list-title' }, '搜索结果'),
          h('span', { className: 'aw-list-count' }, `${visibleSearchResults.length} 篇`)),
        searchState.error
          ? h('div', { className: 'aw-error' }, searchState.error)
          : searchState.loading
          ? h('div', { className: 'aw-empty' }, '搜索中…')
          : visibleSearchResults.length === 0
          ? h('div', { className: 'aw-empty' }, `没有找到包含「${query.trim()}」的条目`)
          : visibleSearchResults.map(item => h('button', {
              key: item.id,
              type: 'button',
              className: 'aw-row',
              onClick: () => setActiveId(item.id),
            },
              h('span', { className: 'aw-row-head' },
                h(CategoryIcon, { icon: categoryIcon(item.category), size: 16, plain: true, library }),
                h('span', { className: 'aw-row-cat' }, item.categoryLabel || categoryLabel(item.category)),
                h('span', { className: 'aw-row-title' }, item.title),
                h('span', { className: 'aw-row-date' }, formatDate(item.date))),
              item.snippet ? h('span', { className: 'aw-row-snippet' }, item.snippet) : h('span', { className: 'aw-row-summary' }, item.summary || ''))))

      return h('div', { className: 'aw-root' },
        h('style', null, CSS),
        h('div', { className: 'aw-header' },
          h('div', null,
            h('h1', { className: 'aw-title' }, searching ? '搜索' : (openCategory ? '知识库' : '分类')),
            h('p', { className: 'aw-subtitle' }, `${snapshot.total || 0} 篇 · 告诉 AI 自动归类`))),
        error ? h('div', { className: 'aw-error', style: { padding: '0 24px 10px' } }, error) : null,
        notice ? h('div', { className: 'aw-hint', onClick: () => setNotice(''), title: '点击关闭', style: { padding: '0 24px 10px', cursor: 'pointer', color: 'var(--dsw-alias-state-success-primary, #34c759)' } }, notice) : null,
        h('div', { className: 'aw-upper' },
          h('div', { className: 'aw-searchbar' },
            h('input', {
              className: 'aw-search', type: 'search', value: query,
              placeholder: `搜索全部 ${snapshot.total || 0} 篇的标题、标签和正文…`,
              onChange: e => setQuery(e.target.value),
              onKeyDown: e => { if (e.key === 'Escape') setQuery('') },
            }),
            searching ? h('button', { className: 'aw-clear', type: 'button', onClick: () => setQuery(''), title: '清除搜索' }, '✕') : null),
          h('div', { className: 'aw-body' }, searching ? searchPanel : (openCategory ? articleList : categoryCards))),
        composerOpen ? h(Composer, { categories, defaultCategory: openCategory, onClose: () => setComposerOpen(false), onSaved: saved }) : null,
        categoryComposerOpen ? h(CategoryComposer, { library, onClose: () => setCategoryComposerOpen(false), onCreated: categoryCreated }) : null,
        activeArticle ? h(ArticleView, {
          key: activeArticle.id,
          article: activeArticle,
          categories,
          library,
          revision: Number.isInteger(snapshot.revision) ? snapshot.revision : 0,
          onClose: () => setActiveId(null),
          onUpdated: updated,
          onDeleted: deleted,
        }) : null)
    }

    // Shared icon template: 24x24 viewBox, ink box x∈[3,21] y∈[3,21], strokeWidth 1.8, no transform.
    function WikiIcon(props) {
      const edge = props?.size || 16
      return h('svg', {
        width: edge, height: edge, viewBox: '0 0 24 24', fill: 'none',
        'aria-hidden': true, style: { display: 'block', flexShrink: 0, width: edge, height: edge },
      },
        h('path', {
          d: 'M3 6.5A2.5 2.5 0 0 1 5.5 4h3.8c.6 0 1.2.2 1.6.7L12.6 6.5h5.9A2.5 2.5 0 0 1 21 9v8.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11Z',
          stroke: 'currentColor', strokeWidth: 1.8, strokeLinejoin: 'round',
        }),
        // `active` is optionally passed by the host slot; defaults to dimmed 0.85 opacity when not active.
        h('path', { d: 'M7 12h10M7 15.5h6.5', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', opacity: props?.active ? 1 : 0.85 }),
      )
    }

    return {
      // Runtime service injection (`slots` Cordis service); package-level UI dependency is declared
      // separately in package.json `dsh.client.inject`.
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          const offRow = ctx.slots.register({ name: 'sidebar.panellist', id: 'wiki', order: 3, label: 'Wiki' }, WikiIcon)
          const offPanel = ctx.slots.register({ name: 'main', key: 'wiki' }, WikiPanel)
          return () => { offRow?.(); offPanel?.() }
        }, 'wiki.clientSlots')
      },
    }
  },
})
