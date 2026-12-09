import { useEffect, useState } from "react";
import { VIEWPORT_BREAKPOINTS } from "../constants/breakpoints";

// Helper function to get window dimensions and screen size category
export type WindowDimensions = {
  width: number;
  height: number;
  isDesktop: boolean;
  isTabletLandscape: boolean;
  isTabletPortrait: boolean;
  isMobile: boolean;
};

function getWindowDimensions(): WindowDimensions {
  const { innerWidth: width, innerHeight: height } = window;

  const isDesktop = width >= VIEWPORT_BREAKPOINTS.desktopMin;
  const isTabletLandscape =
    width >= VIEWPORT_BREAKPOINTS.tabletLandscapeMin &&
    width < VIEWPORT_BREAKPOINTS.desktopMin;
  const isTabletPortrait =
    width >= VIEWPORT_BREAKPOINTS.tabletPortraitMin &&
    width < VIEWPORT_BREAKPOINTS.tabletLandscapeMin;
  const isMobile = width < VIEWPORT_BREAKPOINTS.tabletPortraitMin;

  return {
    width,
    height,
    isDesktop,
    isTabletLandscape,
    isTabletPortrait,
    isMobile,
  };
}

export default function useWindowDimensions(): WindowDimensions {
  const [windowDimensions, setWindowDimensions] = useState(
    getWindowDimensions(),
  );

  useEffect(() => {
    function handleResize() {
      setWindowDimensions(getWindowDimensions());
    }

    window.addEventListener("resize", handleResize);

    return () => window.removeEventListener("resize", handleResize);
  }, []);

  return windowDimensions;
}
