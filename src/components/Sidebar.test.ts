import path from "path";
import { createRequire } from "module";
import React from "react";
import { expect } from "chai";
import sinon from "sinon";
import type { Session } from "next-auth";
import type { NextRouter } from "next/router";
import type User from "shared/User";

type SidebarMod = typeof import("./Sidebar");
type FeaturesMod = typeof import("../shared/Features");
type TrpcMod = typeof import("../trpc");
type ThemeMod = typeof import("../theme");

interface AssetHandler {
  (mod: NodeJS.Module, filename: string): void;
}

const cjsRequire = createRequire(
  path.join(process.cwd(), "src/components/Sidebar.test.ts"),
);

describe("Sidebar", () => {
  let sidebarMod: SidebarMod;
  let featuresMod: FeaturesMod;
  let trpcMod: TrpcMod;
  let themeMod: ThemeMod;
  let rtl: typeof import("@testing-library/react");
  let chakra: typeof import("@chakra-ui/react");
  let nextAuthReact: typeof import("next-auth/react");
  let nextRouter: typeof import("next/router");
  let i18nextMod: typeof import("i18next");
  let reactI18next: typeof import("react-i18next");
  let i18n: import("i18next").i18n;
  let cleanupJsdom: (() => void) | undefined;
  let origTrpcNextDesc: PropertyDescriptor | undefined;
  let prevCssHandler: AssetHandler | undefined;
  let hadCssHandler = false;
  let prevPngHandler: AssetHandler | undefined;
  let hadPngHandler = false;

  const mentorUser: User = {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Test Mentor",
    url: null,
    roles: ["Mentor"],
    email: "mentor@test.com",
    phone: null,
    wechat: null,
    menteeStatus: null,
    pointOfContact: null,
    pointOfContactNote: null,
  };

  before(async function () {
    this.timeout(10000);
    const globalObj = globalThis as Record<string, unknown>;
    delete globalObj.document;
    delete globalObj.window;

    const globalJsdom = cjsRequire(
      "global-jsdom",
    ) as typeof import("global-jsdom");
    cleanupJsdom = globalJsdom();

    if (typeof window.matchMedia !== "function") {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: (query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: () => {},
          removeListener: () => {},
          addEventListener: () => {},
          removeEventListener: () => {},
          dispatchEvent: () => false,
        }),
      });
    }

    for (const key of Object.keys(cjsRequire.cache)) {
      const normalized = key.replace(/\\/g, "/");
      if (
        normalized.includes("/node_modules/react-dom/") ||
        normalized.includes("/node_modules/react-focus-lock/") ||
        normalized.includes("/node_modules/@testing-library/") ||
        normalized.includes("/node_modules/@chakra-ui/") ||
        normalized.includes("/node_modules/@emotion/") ||
        normalized.includes("/node_modules/framer-motion/") ||
        ((normalized.includes("/src/components/") ||
          normalized.includes("/src/pages/") ||
          normalized.includes("/src/theme/")) &&
          !normalized.endsWith(".test.ts"))
      ) {
        delete cjsRequire.cache[key];
      }
    }

    const extensions = (
      cjsRequire as NodeJS.Require & {
        extensions: Record<string, AssetHandler | undefined>;
      }
    ).extensions;
    hadCssHandler = Object.prototype.hasOwnProperty.call(extensions, ".css");
    prevCssHandler = extensions[".css"];
    extensions[".css"] = () => {};
    hadPngHandler = Object.prototype.hasOwnProperty.call(extensions, ".png");
    prevPngHandler = extensions[".png"];
    extensions[".png"] = (moduleObj) => {
      moduleObj.exports = { src: "/logo.png", height: 32, width: 32 };
    };

    trpcMod = cjsRequire("../trpc") as TrpcMod;
    origTrpcNextDesc = Object.getOwnPropertyDescriptor(trpcMod, "trpcNext");
    Object.defineProperty(trpcMod, "trpcNext", {
      configurable: true,
      writable: true,
      enumerable: true,
      value: {
        mentorships: {
          listMyMentorships: {
            useQuery: () => ({ data: [] }),
          },
        },
        users: {
          getUserState: {
            useQuery: () => ({ data: undefined }),
          },
        },
        tasks: {
          getLastTasksUpdatedAt: {
            useQuery: () => ({ data: undefined }),
          },
        },
      },
    });

    sidebarMod = cjsRequire("./Sidebar") as SidebarMod;
    featuresMod = cjsRequire("../shared/Features") as FeaturesMod;
    themeMod = cjsRequire("../theme") as ThemeMod;
    rtl = cjsRequire(
      "@testing-library/react",
    ) as typeof import("@testing-library/react");
    chakra = cjsRequire(
      "@chakra-ui/react",
    ) as typeof import("@chakra-ui/react");
    nextAuthReact = cjsRequire(
      "next-auth/react",
    ) as typeof import("next-auth/react");
    nextRouter = cjsRequire("next/router") as typeof import("next/router");
    i18nextMod = cjsRequire("i18next") as typeof import("i18next");
    reactI18next = cjsRequire(
      "react-i18next",
    ) as typeof import("react-i18next");

    i18n = i18nextMod.createInstance();
    await i18n.init({
      lng: "zh",
      fallbackLng: false,
      ns: ["common"],
      defaultNS: "common",
      resources: { zh: { common: {} } },
      interpolation: { escapeValue: false },
      initImmediate: false,
    });
  });

  afterEach(() => {
    rtl.cleanup();
    sinon.restore();
  });

  after(() => {
    if (origTrpcNextDesc) {
      Object.defineProperty(trpcMod, "trpcNext", origTrpcNextDesc);
    }
    const extensions = (
      cjsRequire as NodeJS.Require & {
        extensions: Record<string, AssetHandler | undefined>;
      }
    ).extensions;
    if (hadCssHandler) {
      extensions[".css"] = prevCssHandler;
    } else {
      delete extensions[".css"];
    }
    if (hadPngHandler) {
      extensions[".png"] = prevPngHandler;
    } else {
      delete extensions[".png"];
    }

    if (typeof window !== "undefined") {
      window.close();
    }
    cleanupJsdom?.();
    const globalObj = globalThis as Record<string, unknown>;
    delete globalObj.document;
    delete globalObj.window;
  });

  function renderSidebar(pathname: string, asPath = pathname) {
    sinon.stub(featuresMod.features, "shudong").value(true);
    sinon.stub(nextRouter, "useRouter").returns({
      pathname,
      asPath,
      route: pathname,
      query: {},
      locale: "zh",
      push: sinon.stub().resolves(true),
    } as unknown as NextRouter);

    const session = {
      me: mentorUser,
      impersonated: undefined,
      expires: "2099-01-01",
    } as unknown as Session;

    return rtl.render(
      React.createElement(
        nextAuthReact.SessionProvider,
        { session },
        React.createElement(
          chakra.ChakraProvider,
          { theme: themeMod.default },
          React.createElement(
            reactI18next.I18nextProvider,
            { i18n },
            React.createElement(sidebarMod.SidebarForDesktop),
          ),
        ),
      ),
    );
  }

  it("colors the entire 树洞 menu item green.600 when unselected", () => {
    const { container } = renderSidebar("/mentors");

    const shudongLink = container.querySelector('a[href="/shudong"]');
    const homeSpaceLink = container.querySelector('a[href="/"]');
    expect(shudongLink).to.not.equal(null);
    expect(homeSpaceLink).to.not.equal(null);

    const shudongStyle = window.getComputedStyle(shudongLink!);
    expect(shudongStyle.color).to.equal("var(--chakra-colors-green-600)");
    expect(shudongStyle.fontWeight).to.equal(
      "var(--chakra-fontWeights-medium)",
    );

    // Icon, label, and hover chevron inherit green.600 from the link.
    const svgs = shudongLink!.querySelectorAll("svg");
    expect(svgs).to.have.lengthOf(2);
    expect(window.getComputedStyle(svgs[0]!).color).to.equal(
      "var(--chakra-colors-green-600)",
    );
    expect(window.getComputedStyle(svgs[1]!).color).to.equal(
      "var(--chakra-colors-green-600)",
    );
    const label = shudongLink!.querySelector("p");
    expect(label?.textContent).to.equal("树洞");
    expect(window.getComputedStyle(label!).color).to.equal(
      "var(--chakra-colors-green-600)",
    );

    // Other unselected menu items keep the default gray.600 color.
    expect(window.getComputedStyle(homeSpaceLink!).color).to.equal(
      "var(--chakra-colors-gray-600)",
    );
  });

  it("switches 树洞 to activeNavLinkColor when selected", () => {
    const { container } = renderSidebar("/shudong/[questionId]", "/shudong/42");

    const shudongLink = container.querySelector('a[href="/shudong"]');
    expect(shudongLink).to.not.equal(null);

    const shudongStyle = window.getComputedStyle(shudongLink!);
    expect(shudongStyle.color).to.equal("var(--chakra-colors-brand-c)");
    expect(shudongStyle.fontWeight).to.equal("var(--chakra-fontWeights-bold)");

    const svgs = shudongLink!.querySelectorAll("svg");
    expect(svgs).to.have.lengthOf(2);
    expect(window.getComputedStyle(svgs[0]!).color).to.equal(
      "var(--chakra-colors-brand-c)",
    );
    const label = shudongLink!.querySelector("p");
    expect(window.getComputedStyle(label!).color).to.equal(
      "var(--chakra-colors-brand-c)",
    );
  });
});
