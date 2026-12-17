import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import {
  asPreviewed,
  endResidentPreviewOn,
  forgetResidentPreview,
  residentPreview,
} from "../api/viewer-preview";
import i18n from "../i18n";
import { pluginNamespace } from "../plugins/plugin-i18n";
import { AppShell } from "./AppShell";
import type { NavItem } from "./nav-items";

/** The page this stand-in router is on; a test may move it. */
const location = vi.hoisted(() => ({ pathname: "/" }));

/** Where the shell sent the reader, if anywhere. */
const navigate = vi.hoisted(() => vi.fn(async () => undefined));

/** What the API answers about plugin views; none unless a test says so. */
const fetchPluginViews = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true, value: { views: [] as unknown[] } })),
);

/**
 * What the API answers about the feed's audiences, which is where the feed's
 * unread count comes from; nothing unless a test says so.
 */
const fetchAudiences = vi.hoisted(() => vi.fn());

vi.mock("../api/feed", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/feed")>()),
  fetchAudiences: () => fetchAudiences(),
}));

/** Who the viewer endpoint says this is; an account unless a test says so. */
const fetchViewer = vi.hoisted(() =>
  vi.fn(async (): Promise<unknown> => ({
    ok: false,
    failure: { status: 0, reason: "offline" },
  })),
);
const endSupportSession = vi.hoisted(() =>
  vi.fn(async () => ({ ok: true, value: undefined })),
);

vi.mock("../api/instance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/instance")>()),
  fetchViewer: () => fetchViewer(),
}));

vi.mock("../api/support", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/support")>()),
  endSupportSession: () => endSupportSession(),
}));

vi.mock("../plugins/plugin-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/plugin-api")>()),
  fetchPluginViews: () => fetchPluginViews(),
}));

/*
 * A plugin's strings live on the data volume, so the stand-in puts the one
 * plugin these tests install into the running catalogue itself, the way the
 * real loader does with what the server answers.
 */
vi.mock("../plugins/plugin-i18n", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../plugins/plugin-i18n")>();
  return {
    ...original,
    loadPluginTranslations: async (pluginId: string): Promise<void> => {
      const { default: running } = await import("../i18n");
      running.addResourceBundle("sv", original.pluginNamespace(pluginId), {
        "view.title": "Boende och lägenheter",
        "boardView.title": "Hantera beläggningen",
      });
    },
  };
});

/**
 * The router's Link needs a router context this test has no use for, so it is
 * replaced with an anchor. The shell's job here is the frame, not routing.
 *
 * It does reproduce what the real Link contributes: the press, and
 * aria-current="page" on the link to the page itself. The shell's own marker
 * comes from the location, which the stand-in useLocation answers.
 */
vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    children,
    className,
    onClick,
  }: {
    to: string;
    children: ReactNode;
    className?: string;
    onClick?: () => void;
  }): ReactElement => (
    <a
      href={to}
      className={className}
      aria-current={to === location.pathname ? "page" : undefined}
      onClick={(event) => {
        event.preventDefault();
        onClick?.();
      }}
    >
      {children}
    </a>
  ),
  useLocation: ({
    select,
  }: {
    select: (value: { pathname: string }) => string;
  }): string => select({ pathname: location.pathname }),
  useNavigate: () => navigate,
}));

/** Child text, held in a constant so the no-literal-string rule stays strict. */
const CHILD_TEXT = "content";

/*
 * Two sections that open and one of one destination: every kind of sign the
 * band has. Two destinations are in the bar.
 */
const NAV: readonly NavItem[] = [
  { to: "/", labelKey: "nav.overview", section: "association", barSlot: 1 },
  {
    to: "/news",
    labelKey: "newsReader.navLabel",
    section: "association",
    count: 3,
  },
  {
    to: "/issues",
    labelKey: "issues.navLabel",
    section: "building",
    barSlot: 2,
  },
  { to: "/meetings", labelKey: "meetings.navLabel", section: "association" },
  {
    to: "/motions",
    labelKey: "motions.navLabel",
    section: "association",
    parent: "/meetings",
  },
  { to: "/address-book", labelKey: "nav.addressBook", section: "board" },
  { to: "/fees", labelKey: "fees.navLabel", section: "board" },
  { to: "/charges", labelKey: "charges.navLabel", section: "board" },
];

function renderShell(props: Partial<Parameters<typeof AppShell>[0]> = {}) {
  return render(
    <AppShell housingCooperativeName="Brf Eksemplet" navItems={NAV} {...props}>
      <p>{CHILD_TEXT}</p>
    </AppShell>,
  );
}

/*
 * Both navigations are in the markup; only one is ever displayed, which the
 * stylesheet decides and this test has none of. The band comes first.
 */
const band = () => screen.getAllByRole("navigation")[0] as HTMLElement;
const bar = () => screen.getAllByRole("navigation")[1] as HTMLElement;
const sheetButton = () => within(bar()).getByRole("button", { name: /Meny/ });

/**
 * The account panel at the band's end, opened. Named by the person, or by the
 * account while nobody is known.
 */
function openAccountPanel(name: RegExp = /Ditt konto/): HTMLElement {
  const trigger = within(screen.getByRole("banner")).getByRole("button", {
    name,
  });
  if (trigger.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(trigger);
  }
  return document.getElementById(
    trigger.getAttribute("aria-controls") ?? "",
  ) as HTMLElement;
}

/** The link targets inside the element a trigger controls. */
function linksControlledBy(trigger: HTMLElement): string[] {
  const panel = document.getElementById(
    trigger.getAttribute("aria-controls") ?? "",
  );
  if (panel === null) {
    throw new Error("the trigger controls nothing");
  }
  return within(panel)
    .getAllByRole("link")
    .map((link) => link.getAttribute("href") ?? "");
}

/*
 * A phone's window. jsdom answers matchMedia from its own 1024px window, which
 * is exactly where the band takes over (64rem), so the menu's sheet would close
 * itself the moment it opened. These tests mean the bar, which is a window
 * narrower than that.
 */
beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  location.pathname = "/";
  fetchPluginViews.mockClear();
  fetchAudiences.mockReset();
  vi.useRealTimers();
  fetchViewer.mockClear();
  endSupportSession.mockClear();
  navigate.mockClear();
  i18n.removeResourceBundle("sv", pluginNamespace("occupancy"));
});

describe("AppShell", () => {
  it("carries the housing cooperative's identity in the band", () => {
    renderShell();
    expect(screen.getByText("Brf Eksemplet")).toBeTruthy();
  });

  it("gives both navigations the one name", () => {
    renderShell();

    // Two navigations exist because they sit in different parents and CSS
    // cannot move an element between them. Only one is ever exposed: the other
    // is display:none at that width, which removes it from the accessibility
    // tree too. They share a label because they are the same navigation.
    const navs = screen.getAllByRole("navigation");
    expect(navs).toHaveLength(2);
    for (const nav of navs) {
      expect(nav.getAttribute("aria-label")).toBe("Huvudnavigering");
    }
  });

  it("puts one sign per offered section in the band, and the account panel at its end", () => {
    renderShell({ personName: "Anna Lindqvist" });

    const signs = within(band())
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(signs).toEqual(["Föreningen3", "Ärenden", "Styrelsen"]);

    // Outside the navigation, at the band's end, whatever comes before it.
    const account = within(screen.getByRole("banner")).getByRole("button", {
      name: "Anna Lindqvist",
    });
    expect(band().contains(account)).toBe(false);
    expect(account.parentElement?.className).toContain("ml-auto");
  });

  it("reaches every destination from both navigations", () => {
    renderShell();
    const everything = NAV.map((item) => item.to).toSorted();

    /*
     * The one list is what keeps them in step: a destination cannot appear in
     * one and be forgotten in the other. In the band, every sign that opens is
     * opened and every sign that is a link is read.
     */
    const inTheBand: string[] = [];
    for (const item of within(band()).getAllByRole("listitem")) {
      const sign = item.firstElementChild as HTMLElement;
      if (sign.tagName === "A") {
        inTheBand.push(sign.getAttribute("href") ?? "");
        continue;
      }
      fireEvent.click(sign);
      inTheBand.push(...linksControlledBy(sign));
      fireEvent.click(sign);
    }
    expect(inTheBand.toSorted()).toEqual(everything);

    // On a phone the sheet behind the menu holds every one of them again.
    fireEvent.click(sheetButton());
    expect(linksControlledBy(sheetButton()).toSorted()).toEqual(everything);
  });

  it("sets a destination in under its parent, in the band and in the sheet", () => {
    renderShell();

    const indented = (links: HTMLElement) =>
      within(links)
        .getAllByRole("link")
        .filter((link) => /\bms-4\b/u.test(link.className))
        .map((link) => link.textContent);

    const association = within(band()).getByRole("button", {
      name: /Föreningen/,
    });
    fireEvent.click(association);
    const panel = document.getElementById(
      association.getAttribute("aria-controls") ?? "",
    ) as HTMLElement;
    const names = within(panel)
      .getAllByRole("link")
      .map((link) => link.textContent);
    expect(names.indexOf("Motioner")).toBe(names.indexOf("Stämmor") + 1);
    expect(indented(panel)).toEqual(["Motioner"]);

    fireEvent.click(association);
    fireEvent.click(sheetButton());
    const sheet = document.getElementById(
      sheetButton().getAttribute("aria-controls") ?? "",
    ) as HTMLElement;
    expect(indented(sheet)).toEqual(["Motioner"]);
  });

  it("holds the bar's destinations in their columns and the menu in the fourth", () => {
    renderShell();

    const columns = within(bar())
      .getAllByRole("listitem")
      .map((item) => [item.className, item.textContent]);
    expect(columns).toEqual([
      ["col-start-1", "Översikt"],
      ["col-start-2", "Ärenden"],
      ["col-start-4", "Meny3"],
    ]);
    expect(sheetButton().getAttribute("aria-expanded")).toBe("false");
  });

  it("shows a count on the sign that holds it, and on the menu it is behind", () => {
    renderShell();
    // The news' 3, summed on Föreningen and on Meny, which covers every
    // destination outside the bar.
    expect(screen.getAllByText("3")).toHaveLength(2);
  });

  it("makes the room inert while the sheet covers it, and live again after", () => {
    renderShell();
    const main = screen.getByRole("main");
    expect(main.hasAttribute("inert")).toBe(false);

    fireEvent.click(sheetButton());
    expect(sheetButton().getAttribute("aria-expanded")).toBe("true");
    expect(main.hasAttribute("inert")).toBe(true);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(main.hasAttribute("inert")).toBe(false);
    expect(sheetButton().getAttribute("aria-expanded")).toBe("false");
  });

  it("releases the room when a destination in the sheet is chosen", () => {
    renderShell();
    fireEvent.click(sheetButton());

    fireEvent.click(within(bar()).getByRole("link", { name: "Avgifter" }));

    expect(screen.getByRole("main").hasAttribute("inert")).toBe(false);
  });

  it("marks the menu as where you are when the page is not in the bar", () => {
    location.pathname = "/meetings";
    renderShell();

    expect(sheetButton().getAttribute("aria-current")).toBe("true");
    expect(sheetButton().className).toContain("border-trust-register");
    for (const link of within(bar()).getAllByRole("link")) {
      expect(link.className).not.toContain("border-trust-register");
    }
  });

  it("leaves the menu unmarked when the page is one of the bar's", () => {
    renderShell();
    expect(sheetButton().hasAttribute("aria-current")).toBe(false);
  });

  it("marks the active destination with more than colour", () => {
    renderShell();

    /*
     * DESIGN.md: colour is never the only signal - and a brass-on-dark shift is
     * exactly what a red-green colour blind board member cannot see. Both
     * navigations therefore carry a 3px brass edge where you are: the band
     * underlines the section's sign, the bar rules the item's top edge. The bar
     * once changed only text-trust-register, which this catches.
     */
    const sign = within(band()).getByRole("button", { name: /Föreningen/ });
    expect(sign.getAttribute("aria-current")).toBe("true");
    expect(sign.className).toMatch(/border-trust-register/);

    const item = within(bar()).getByRole("link", { name: "Översikt" });
    expect(item.getAttribute("aria-current")).toBe("page");
    expect(item.className).toMatch(/border-t-\[3px\]/);
    expect(item.className).toMatch(/border-trust-register/);
  });

  it("keeps the frame off paper", () => {
    renderShell();
    expect(screen.getByRole("banner").className).toContain("print:hidden");
    expect(bar().className).toContain("print:hidden");
  });

  it("puts the signed-in person's own things under their name", () => {
    const onSignOut = vi.fn();
    renderShell({ personName: "Anna Lindqvist", onSignOut });

    const panel = openAccountPanel(/Anna Lindqvist/);
    expect(
      within(panel)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Dina inställningar", "Logga ut"]);
    const signOut = within(panel).getByRole("button", { name: "Logga ut" });
    // On the board, so it rings in the on-board brass like the signs.
    expect(signOut.className).toContain("focus-visible:outline-trust-register");

    fireEvent.click(signOut);
    expect(onSignOut).toHaveBeenCalledTimes(1);
  });

  it("names the account panel after the account while nobody is known", () => {
    renderShell();
    expect(screen.queryByText("Anna Lindqvist")).toBeNull();
    expect(
      within(openAccountPanel()).getByRole("link", {
        name: "Dina inställningar",
      }),
    ).toBeTruthy();
  });

  it("offers sign-out only when the caller handles it", () => {
    renderShell();
    expect(
      within(openAccountPanel()).queryByRole("button", { name: "Logga ut" }),
    ).toBeNull();
  });

  it("keeps the person's settings out of both navigations", () => {
    renderShell();
    expect(within(band()).queryByText("Dina inställningar")).toBeNull();
    fireEvent.click(sheetButton());
    expect(within(bar()).queryByText("Dina inställningar")).toBeNull();
    expect(linksControlledBy(sheetButton())).not.toContain("/settings");
  });

  it("renders its children in the room below the band", () => {
    renderShell();
    const main = screen.getByRole("main");
    expect(main.textContent).toContain(CHILD_TEXT);
  });
});

describe("a support session", () => {
  function asSupporter(): void {
    fetchViewer.mockResolvedValueOnce({
      ok: true,
      value: {
        personId: "admin-1",
        firstName: "Astrid",
        lastName: "Admin",
        preferredLocale: "sv",
        capabilities: ["association:read"],
        housingCooperative: null,
        support: {
          supporter: "Kim at the host",
          endsAt: "2026-10-20T18:00:00.000Z",
        },
      },
    });
  }

  it("says on the screen who is looking, that nothing can change, and when it ends", async () => {
    asSupporter();
    renderShell({ personName: "Astrid Admin" });

    const banner = await screen.findByText(/Kim at the host tittar på/);
    expect(banner.textContent).toContain("Inget kan ändras");
    // The association's clock: 18:00 UTC is 20:00 in Stockholm in October.
    expect(banner.textContent).toContain("20:00");
    expect(screen.getByText("Support, endast läsning")).toBeTruthy();
    // The account panel is the supporter's, under their name and role.
    expect(
      within(screen.getByRole("banner")).getByRole("button", {
        name: "Kim at the host Support, endast läsning",
      }),
    ).toBeTruthy();
    expect(screen.queryByText("Astrid Admin")).toBeNull();
    expect(screen.queryByText("Administratör")).toBeNull();
  });

  describe("signing out", () => {
    const assign = vi.fn();

    beforeEach(() => {
      // Only the navigation: jsdom cannot leave the document.
      vi.stubGlobal("location", { assign });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      assign.mockClear();
    });

    it("ends the support session rather than an account's, then leaves for the support page", async () => {
      asSupporter();
      const onSignOut = vi.fn();
      renderShell({ personName: "Astrid Admin", onSignOut });

      await screen.findByText(/Kim at the host tittar på/);
      fireEvent.click(
        within(openAccountPanel(/Kim at the host/)).getByRole("button", {
          name: "Logga ut",
        }),
      );

      expect(endSupportSession).toHaveBeenCalledTimes(1);
      expect(onSignOut).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(assign).toHaveBeenCalledWith("/app/support");
      });
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it.each([
      ["the instance cannot be reached", { status: 0, reason: "offline" }],
      ["the server fails", { status: 500, reason: "unexpected" }],
    ])(
      "stays, says the session is still open and offers to try again when %s",
      async (_case, failure) => {
        asSupporter();
        endSupportSession.mockResolvedValueOnce({
          ok: false,
          failure,
        } as never);
        renderShell();

        await screen.findByText(/Kim at the host tittar på/);
        fireEvent.click(
          within(openAccountPanel(/Kim at the host/)).getByRole("button", {
            name: "Logga ut",
          }),
        );

        const alert = await screen.findByRole("alert");
        expect(alert.textContent).toContain("fortfarande öppen");
        expect(assign).not.toHaveBeenCalled();
        // The banner stays: the session is still the one looking.
        expect(screen.getByText(/Kim at the host tittar på/)).toBeTruthy();

        fireEvent.click(
          within(alert).getByRole("button", { name: "Logga ut igen" }),
        );

        expect(endSupportSession).toHaveBeenCalledTimes(2);
        await waitFor(() => {
          expect(assign).toHaveBeenCalledWith("/app/support");
        });
      },
    );
  });

  it("holds sign-out back while the end of the support session is unanswered", async () => {
    asSupporter();
    endSupportSession.mockReturnValueOnce(new Promise(() => {}) as never);
    renderShell();

    await screen.findByText(/Kim at the host tittar på/);
    fireEvent.click(
      within(openAccountPanel(/Kim at the host/)).getByRole("button", {
        name: "Logga ut",
      }),
    );

    const again = within(openAccountPanel(/Kim at the host/)).getByRole(
      "button",
      { name: "Logga ut" },
    ) as HTMLButtonElement;
    expect(again.disabled).toBe(true);
    expect(endSupportSession).toHaveBeenCalledTimes(1);
  });

  it("says nothing of the kind to an account", async () => {
    renderShell({ personName: "Astrid Admin" });

    await waitFor(() => {
      expect(fetchViewer).toHaveBeenCalled();
    });
    expect(screen.getByText("Astrid Admin")).toBeTruthy();
    expect(screen.queryByText(/tittar på/)).toBeNull();
  });
});

describe("a plugin's view in the navigation", () => {
  /** The fixture plugin's view, as the API describes it to this account. */
  function offering(section: string | null): void {
    fetchPluginViews.mockResolvedValueOnce({
      ok: true,
      value: {
        views: [
          {
            id: "occupancy",
            titleKey: "view.title",
            module: "./View",
            remoteEntry: "/api/plugins/occupancy/client/remoteEntry.js",
            section,
            boardView: null,
          },
        ],
      },
    });
  }

  /** The destinations behind one of the band's signs, by their names. */
  function namesUnder(sign: RegExp): (string | null)[] {
    const trigger = within(band()).getByRole("button", { name: sign });
    fireEvent.click(trigger);
    const panel = document.getElementById(
      trigger.getAttribute("aria-controls") ?? "",
    ) as HTMLElement;
    return within(panel)
      .getAllByRole("link")
      .map((link) => link.textContent);
  }

  it("stands in the section its manifest names, after the core's own, under its title", async () => {
    offering("board");
    renderShell();

    // In the sheet behind the menu, with every other destination, once the
    // answer and the plugin's strings are in. Its title is read in the
    // plugin's namespace, not the core's.
    fireEvent.click(sheetButton());
    await screen.findByRole("link", { name: "Boende och lägenheter" });
    expect(linksControlledBy(sheetButton())).toContain("/plugin/occupancy");
    fireEvent.click(sheetButton());

    expect(namesUnder(/Styrelsen/)).toEqual([
      "Adressbok",
      "Avgifter",
      "Debiteringar",
      "Boende och lägenheter",
    ]);
  });

  it("is in neither navigation when this account is offered it nowhere", async () => {
    offering(null);
    renderShell();

    await vi.waitFor(() => {
      expect(fetchPluginViews).toHaveBeenCalled();
    });
    fireEvent.click(sheetButton());
    expect(linksControlledBy(sheetButton())).not.toContain("/plugin/occupancy");
    expect(screen.queryByText("Boende och lägenheter")).toBeNull();
  });

  it("marks its section as where you are on the view's own page", async () => {
    location.pathname = "/plugin/occupancy";
    offering("board");
    renderShell();

    // The page is behind the menu on a phone, and in the board's section in
    // the band.
    await vi.waitFor(() => {
      expect(sheetButton().getAttribute("aria-current")).toBe("true");
    });
    const sign = within(band()).getByRole("button", { name: /Styrelsen/ });
    expect(sign.getAttribute("aria-current")).toBe("true");
  });

  it("leaves the core's navigation as it is when the list cannot be read", async () => {
    fetchPluginViews.mockResolvedValueOnce({
      ok: false,
      failure: { status: 500, reason: "unexpected" },
    } as never);
    renderShell();

    await vi.waitFor(() => {
      expect(fetchPluginViews).toHaveBeenCalled();
    });
    fireEvent.click(sheetButton());
    expect(linksControlledBy(sheetButton()).toSorted()).toEqual(
      NAV.map((item) => item.to).toSorted(),
    );
  });
});

/**
 * The mark in the band.
 *
 * The band is dark and a logo is somebody else's artwork, most of it drawn in
 * dark ink on white. What the shell does about that is the point of these
 * cases: with a variant made for dark surfaces it uses that one, and without it
 * puts the mark on a light plate rather than letting it disappear.
 */
describe("the resident preview", () => {
  /** A board member who lives here, as the viewer endpoint would answer. */
  function offered(): void {
    act(() => {
      asPreviewed({
        personId: "person-1",
        firstName: "Berit",
        lastName: "Styrelse",
        preferredLocale: "sv",
        capabilities: ["issues:handle", "self:manage", "issues:report"],
        housingCooperative: null,
      });
    });
  }

  /** The switch, in the account panel, opened; undefined where it is not. */
  function startButton(): HTMLElement | null {
    return within(openAccountPanel(/Berit Styrelse|Ditt konto/)).queryByRole(
      "button",
      { name: "Visa som boende" },
    );
  }

  function start(): void {
    const button = startButton();
    if (button === null) {
      throw new Error("the resident preview is not offered");
    }
    fireEvent.click(button);
  }

  afterEach(() => {
    forgetResidentPreview();
    sessionStorage.clear();
  });

  it("is not offered before the viewer is known, nor to an account it is not offered to", () => {
    renderShell();
    expect(startButton()).toBeNull();
  });

  it("is offered in the account panel, between their settings and signing out, and nowhere else", () => {
    renderShell({ personName: "Berit Styrelse", onSignOut: vi.fn() });
    offered();

    expect(
      within(openAccountPanel(/Berit Styrelse/))
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Dina inställningar", "Visa som boende", "Logga ut"]);
    // Not in the phone's sheet: the band, and the account panel in it, are there at
    // every width.
    fireEvent.click(sheetButton());
    expect(
      within(bar()).queryByRole("button", { name: "Visa som boende" }),
    ).toBeNull();
  });

  it("says it is on, on the page, with the one control that ends it", () => {
    renderShell();
    offered();
    const before = residentPreview().generation;
    start();

    expect(residentPreview()).toMatchObject({
      on: true,
      generation: before + 1,
    });
    expect(navigate).not.toHaveBeenCalled();
    // The account panel closed behind the choice.
    expect(
      within(screen.getByRole("banner"))
        .getByRole("button", { name: /Ditt konto/ })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("Du tittar som boende.");
    // Not offered again while it is on: the notice carries the way out.
    expect(startButton()).toBeNull();

    fireEvent.click(within(notice).getByRole("button", { name: "Sluta" }));
    expect(residentPreview().on).toBe(false);
    expect(screen.queryByRole("status")).toBeNull();
    expect(startButton()).not.toBeNull();
  });

  it("opens the overview when started on one of the board's pages", () => {
    location.pathname = "/board/issues";
    renderShell();
    offered();
    const before = residentPreview().generation;
    start();

    expect(residentPreview()).toMatchObject({ on: true, generation: before });
    expect(navigate).toHaveBeenCalledWith({ to: "/" });
  });

  it("takes a plugin's view in the board's section with the board's pages", async () => {
    fetchPluginViews.mockResolvedValueOnce({
      ok: true,
      value: {
        views: [
          {
            id: "occupancy",
            titleKey: "view.title",
            module: "./View",
            remoteEntry: "/api/plugins/occupancy/client/remoteEntry.js",
            section: "board",
            boardView: null,
          },
        ],
      },
    });
    renderShell();
    offered();
    fireEvent.click(sheetButton());
    await screen.findByRole("link", { name: "Boende och lägenheter" });
    fireEvent.click(sheetButton());

    start();
    fireEvent.click(sheetButton());
    expect(linksControlledBy(sheetButton())).not.toContain("/plugin/occupancy");
  });

  it("takes a plugin's board view with the board's pages, and keeps its residents' view", async () => {
    fetchPluginViews.mockResolvedValueOnce({
      ok: true,
      value: {
        views: [
          {
            id: "occupancy",
            titleKey: "view.title",
            module: "./View",
            remoteEntry: "/api/plugins/occupancy/client/remoteEntry.js",
            section: "building",
            boardView: {
              titleKey: "boardView.title",
              module: "./BoardView",
              offered: true,
            },
          },
        ],
      },
    });
    renderShell();
    offered();
    fireEvent.click(sheetButton());
    await screen.findByRole("link", { name: "Hantera beläggningen" });
    expect(linksControlledBy(sheetButton())).toContain(
      "/board/plugin/occupancy",
    );
    fireEvent.click(sheetButton());

    start();
    fireEvent.click(sheetButton());
    expect(linksControlledBy(sheetButton())).not.toContain(
      "/board/plugin/occupancy",
    );
    expect(linksControlledBy(sheetButton())).toContain("/plugin/occupancy");
  });

  it("says why it ended on the board's page that ended it, and only there", () => {
    location.pathname = "/board/issues";
    offered();
    const { unmount } = renderShell();
    start();
    act(() => {
      endResidentPreviewOn("/board/issues");
    });
    expect(screen.getByRole("status").textContent).toBe(
      "Förhandsgranskningen avslutades: den här sidan är styrelsens.",
    );
    unmount();

    location.pathname = "/";
    renderShell();
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("the housing cooperative's mark", () => {
  const LIGHT = "/api/media/light-1";
  const DARK = "/api/media/dark-1";

  /** The mark carries no alt text: the name beside it is already there. */
  const mark = () => screen.queryByRole("presentation");

  it("is absent until one is uploaded", () => {
    renderShell({ logo: { light: null, dark: null } });

    expect(mark()).toBeNull();
  });

  it("uses the dark-surface variant when there is one", () => {
    renderShell({ logo: { light: LIGHT, dark: DARK } });

    const image = mark();

    expect(image?.getAttribute("src")).toBe(DARK);
    expect(image?.parentElement?.className ?? "").not.toContain("bg-raised");
  });

  it("puts the plain mark on a light plate when there is not", () => {
    renderShell({ logo: { light: LIGHT, dark: null } });

    const image = mark();

    expect(image?.getAttribute("src")).toBe(LIGHT);
    // The plate is the deliberate fallback: a dark-ink mark straight on the
    // band would be invisible, and the settings screen previews this exact
    // case so a board sees it rather than discovers it.
    expect(image?.parentElement?.className ?? "").toContain("bg-raised");
  });

  it("says nothing to a screen reader that the name has not said", () => {
    renderShell({ logo: { light: LIGHT, dark: null } });

    expect(mark()?.getAttribute("alt")).toBe("");
    expect(screen.getByText("Brf Eksemplet")).toBeTruthy();
  });

  it("cannot take the band from the name and the navigation", () => {
    /*
     * A mark's proportions are the association's own, and nothing in the upload
     * bounds them. Constrained by height alone, one twenty times as wide as it
     * is tall would fill the band, and shrink-0 - which is there so the mark
     * does not collapse - would stop it giving the room back. Both variants are
     * therefore bounded in width as well and contained inside that box.
     */
    for (const { logo, maxWidth } of [
      { logo: { light: LIGHT, dark: DARK }, maxWidth: "max-w-36" },
      { logo: { light: LIGHT, dark: null }, maxWidth: "max-w-32" },
    ]) {
      const view = renderShell({ logo });
      const className = mark()?.className ?? "";

      expect(className).toContain(maxWidth);
      expect(className).toContain("object-contain");
      view.unmount();
    }
  });
});

describe("the feed's unread count", () => {
  const FEED_ENTRY: NavItem = {
    to: "/feed",
    labelKey: "feed.navLabel",
    section: "association",
  };

  /** The audiences answer, with this many unread in each. */
  function audiences(...unread: number[]) {
    return {
      ok: true as const,
      value: {
        audiences: unread.map((count, index) => ({
          id: `audience-${String(index)}`,
          kind: "GROUP" as const,
          name: `Grupp ${String(index)}`,
          unread: count,
          lastPostAt: null,
          readAt: null,
        })),
        mayCreateGroup: true,
        mayPostAsBoard: false,
      },
    };
  }

  /** The feed's link in the band's association section. */
  function feedLink(): HTMLElement {
    fireEvent.click(
      within(band()).getByRole("button", { name: /Föreningen/u }),
    );
    return within(band()).getByRole("link", { name: /Flöde/u });
  }

  it("is the sum over every audience, on the feed's entry", async () => {
    fetchAudiences.mockResolvedValue(audiences(2, 0, 3));
    renderShell({ navItems: [...NAV, FEED_ENTRY] });

    await waitFor(() => {
      expect(feedLink().textContent).toContain("5");
    });
  });

  it("is not asked for by an account the feed is not offered to", () => {
    renderShell();
    expect(fetchAudiences).not.toHaveBeenCalled();
  });

  it("shows no plate while nothing is unread, nor when the count cannot be read", async () => {
    fetchAudiences.mockResolvedValue(audiences(0, 0));
    const view = renderShell({ navItems: [...NAV, FEED_ENTRY] });
    await waitFor(() => {
      expect(fetchAudiences).toHaveBeenCalled();
    });
    expect(feedLink().textContent).toBe("Flöde");
    view.unmount();

    fetchAudiences.mockResolvedValue({
      ok: false,
      failure: { status: 0, reason: "offline" },
    });
    renderShell({ navItems: [...NAV, FEED_ENTRY] });
    await waitFor(() => {
      expect(fetchAudiences).toHaveBeenCalledTimes(2);
    });
    expect(feedLink().textContent).toBe("Flöde");
  });

  it("moves on the half-minute poll", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fetchAudiences.mockResolvedValue(audiences(1));
    renderShell({ navItems: [...NAV, FEED_ENTRY] });
    await waitFor(() => {
      expect(feedLink().textContent).toContain("1");
    });

    fetchAudiences.mockResolvedValue(audiences(4));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    await waitFor(() => {
      expect(feedLink().textContent).toContain("4");
    });
  });
});
