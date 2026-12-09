export const VIEWPORT_BREAKPOINTS = Object.freeze({
  mobileMax: 767.9,
  tabletPortraitMin: 768,
  tabletPortraitMax: 1023.9,
  tabletLandscapeMin: 1024,
  tabletLandscapeMax: 1335.9,
  desktopMin: 1336,
});

export const VIEWPORT_MEDIA_QUERIES = Object.freeze({
  mobile: `(max-width: ${VIEWPORT_BREAKPOINTS.mobileMax}px)`,
  tabletPortrait: `(min-width: ${VIEWPORT_BREAKPOINTS.tabletPortraitMin}px) and (max-width: ${VIEWPORT_BREAKPOINTS.tabletPortraitMax}px)`,
  tabletLandscape: `(min-width: ${VIEWPORT_BREAKPOINTS.tabletLandscapeMin}px) and (max-width: ${VIEWPORT_BREAKPOINTS.tabletLandscapeMax}px)`,
  desktop: `(min-width: ${VIEWPORT_BREAKPOINTS.desktopMin}px)`,
});
