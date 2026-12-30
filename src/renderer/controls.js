// --- UI Controls: search, media filter, view menu, sort, folder, bottom bar, user pill ---

import { state, CONFIG, saveViewState, applyTheme, VALID_PAGE_SIZES } from './state.js';
import { escapeHtml, stopControlEvents, updateResultsCount, showToast } from './helpers.js';
import { rebuildGrid } from './grid.js';
import { selectState, enterSelectMode, exitSelectMode, downloadSelected } from './select.js';
import { startSync } from './sync.js';

const SORT_LABELS = {
  newest: "Newest",
  oldest: "Oldest",
  likes: "Most Liked",
  bookmarks: "Most Bookmarked",
  reposts: "Most Reposted",
};

// Keep aria-expanded on every dropdown pill in sync with its `.open` class.
const syncDropdownAria = (dropdown) => {
  if (!dropdown || !dropdown.classList?.contains("folder-dropdown")) return;
  dropdown._trigger?.setAttribute("aria-expanded", String(dropdown.classList.contains("open")));
};
if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
  new MutationObserver((records) => {
    for (const r of records) syncDropdownAria(r.target);
  }).observe(document.body, { attributes: true, attributeFilter: ["class"], subtree: true });
}

// Make every dropdown pill keyboard-operable (Enter/Space to open, Escape to close).
const wireDropdownPill = (pill, dropdown) => {
  dropdown._trigger = pill;
  pill.setAttribute("role", "button");
  pill.setAttribute("tabindex", "0");
  pill.setAttribute("aria-haspopup", "true");
  pill.setAttribute("aria-expanded", "false");
  pill.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      pill.click();
    } else if (e.key === "Escape" && dropdown.classList.contains("open")) {
      e.stopPropagation();
      dropdown.classList.remove("open");
      pill.focus();
    }
  });
};

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  const open = document.querySelector(".folder-dropdown.open");
  if (open) {
    open.classList.remove("open");
    open._trigger?.focus();
  }
});

// Close every open dropdown except the one passed in. All dropdowns share
// the `.folder-dropdown` class, so a single selector catches them regardless
// of their individual IDs.
const closeOtherDropdowns = (keepOpen = null) => {
  document.querySelectorAll(".folder-dropdown.open").forEach((d) => {
    if (d !== keepOpen) d.classList.remove("open");
  });
};

export const createControlsRight = (container = document.body) => {
  const bar = document.createElement("div");
  bar.id = "controls-right";
  bar.className = "controls-right";
  stopControlEvents(bar);
  container.appendChild(bar);
  return bar;
};

export const createAppLogo = (container = document.body) => {
  const logo = document.createElement("div");
  logo.id = "app-logo";
  logo.className = "app-logo";
  logo.innerHTML = `<img src="assets/AppLogo.svg" alt="ColleX" draggable="false">`;
  container.appendChild(logo);
};

export const createSearchBar = (container = document.body) => {
  const bar = document.createElement("div");
  bar.id = "search-bar";
  bar.className = "search-bar";
  bar.innerHTML = `
    <svg class="search-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
      <circle cx="11" cy="11" r="8"></circle>
      <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
    </svg>
    <input id="search-input" type="text" aria-label="Search bookmarks by text or author" placeholder="Search by text or author…" autocomplete="off" spellcheck="false">
    <button id="search-clear" class="search-clear" aria-label="Clear search">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
        <line x1="18" y1="6" x2="6" y2="18"></line>
        <line x1="6" y1="6" x2="18" y2="18"></line>
      </svg>
    </button>
  `;
  stopControlEvents(bar);
  container.appendChild(bar);

  const input = document.getElementById("search-input");
  const clearBtn = document.getElementById("search-clear");

  input.addEventListener("input", () => {
    state.activeSearch = input.value;
    clearBtn.style.opacity = state.activeSearch ? "1" : "0";
    clearBtn.style.pointerEvents = state.activeSearch ? "auto" : "none";
    clearTimeout(state.searchDebounceTimer);
    state.searchDebounceTimer = setTimeout(() => rebuildGrid(false), 250);
  });

  clearBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    input.value = "";
    state.activeSearch = "";
    clearBtn.style.opacity = "0";
    clearBtn.style.pointerEvents = "none";
    rebuildGrid(false);
  });

  document.addEventListener("keydown", (e) => {
    const active = document.activeElement;
    const typing = active === input || active?.tagName === "TEXTAREA" || active?.isContentEditable;
    if (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      input.focus();
      input.select();
    } else if (e.key === "Escape" && active === input) {
      if (input.value) {
        input.value = "";
        state.activeSearch = "";
        clearBtn.style.opacity = "0";
        clearBtn.style.pointerEvents = "none";
        rebuildGrid(false);
      } else {
        input.blur();
      }
    }
  });
};

export const createMediaTypeFilter = (container = document.body) => {
  const wrap = document.createElement("div");
  wrap.id = "media-filter";
  wrap.className = "media-filter";
  stopControlEvents(wrap);

  const types = [
    { value: "all", label: "All" },
    { value: "photo", label: "Photos" },
    { value: "video", label: "Videos" },
    { value: "gif", label: "GIFs" },
  ];

  for (const t of types) {
    const btn = document.createElement("button");
    btn.className =
      "media-filter-btn" + (t.value === state.activeMediaType ? " active" : "");
    btn.dataset.type = t.value;
    btn.textContent = t.label;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (t.value === state.activeMediaType) return;
      state.activeMediaType = t.value;
      wrap.querySelectorAll(".media-filter-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      saveViewState();
      rebuildGrid();
    });
    wrap.appendChild(btn);
  }

  container.appendChild(wrap);
};

export const createBottomControls = () => {
  const wrap = document.createElement("div");
  wrap.className = "bottom-controls";

  const badge = document.createElement("div");
  badge.id = "results-count";
  badge.className = "results-count";
  updateResultsCount(state.filteredBookmarks.length);

  // Pagination pill + sidebar
  const pagPill = document.createElement("div");
  pagPill.id = "pagination-pill";
  pagPill.className = "pagination-pill";
  pagPill.setAttribute("role", "button");
  pagPill.setAttribute("tabindex", "0");
  pagPill.setAttribute("aria-haspopup", "dialog");
  pagPill.setAttribute("aria-expanded", "false");
  const updatePagPillLabel = () => {
    const label = state.paginationMode === "paged" ? "Paged" : "Infinite Scroll";
    const size = state.pageSize;
    pagPill.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="9" y1="21" x2="9" y2="9"/>
      </svg>
      <span>${label} &middot; ${size}</span>
    `;
  };
  updatePagPillLabel();

  const overlay = document.getElementById("pag-modal-overlay");
  const modalContent = document.getElementById("pag-modal-content");
  const modalClose = overlay.querySelector(".pag-modal-close");

  const renderModalContent = () => {
    modalContent.innerHTML = `
      <div class="pag-modal-section">
        <div class="pag-modal-label">Loading Mode</div>
        <div class="pag-modal-options">
          <button class="pag-modal-option${state.paginationMode === "infinite" ? " active" : ""}" data-mode="infinite">
            <span class="pag-modal-radio"></span>
            <span>Infinite Scroll</span>
          </button>
          <button class="pag-modal-option${state.paginationMode === "paged" ? " active" : ""}" data-mode="paged">
            <span class="pag-modal-radio"></span>
            <span>Paged</span>
          </button>
        </div>
      </div>

      <div class="pag-modal-divider"></div>

      <div class="pag-modal-section">
        <div class="pag-modal-label">Items per Page</div>
        <div class="pag-modal-options">
          ${VALID_PAGE_SIZES.map((s) => `
            <button class="pag-modal-option${state.pageSize === s ? " active" : ""}" data-size="${s}">
              <span class="pag-modal-radio"></span>
              <span>${s}</span>
            </button>
          `).join("")}
        </div>
      </div>
    `;

    const wireUp = () => {
      // Wire up mode
      modalContent.querySelectorAll("[data-mode]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const mode = btn.dataset.mode;
          if (mode === state.paginationMode) return;
          state.paginationMode = mode;
          state.currentPage = 1;
          saveViewState();
          updatePagPillLabel();
          rebuildGrid();
          renderModalContent(); // re-render to show new active state
        });
      });

      // Wire up page size
      modalContent.querySelectorAll("[data-size]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const size = Number(btn.dataset.size);
          if (size === state.pageSize) return;
          state.pageSize = size;
          state.currentPage = 1;
          saveViewState();
          updatePagPillLabel();
          rebuildGrid();
          renderModalContent(); // re-render to show new active state
        });
      });
    };
    wireUp();
  };

  const openModal = () => {
    renderModalContent();
    overlay.classList.add("open");
    pagPill.setAttribute("aria-expanded", "true");
    modalContent.querySelector(".pag-modal-option")?.focus();
  };

  const closeModal = (restoreFocus = false) => {
    overlay.classList.remove("open");
    pagPill.setAttribute("aria-expanded", "false");
    if (restoreFocus) pagPill.focus();
  };

  modalClose.addEventListener("click", () => closeModal());
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && overlay.classList.contains("open")) closeModal(true);
  });

  pagPill.addEventListener("click", (e) => {
    e.stopPropagation();
    openModal();
  });
  pagPill.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openModal();
    }
  });

  const selectToggle = document.createElement("button");
  selectToggle.id = "select-toggle";
  selectToggle.className = "select-toggle";
  selectToggle.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg><span>Multiple Select</span>`;
  selectToggle.addEventListener("click", () => {
    if (selectState.isSelectMode) exitSelectMode();
    else enterSelectMode();
  });

  wrap.appendChild(badge);
  wrap.appendChild(pagPill);
  wrap.appendChild(selectToggle);

  // Sync button — only shown when running inside Electron
  if (window.electronAPI?.isElectron) {
    const syncWrapper = document.createElement("div");
    syncWrapper.className = "sync-menu-wrapper";

    const syncBtn = document.createElement("button");
    syncBtn.id = "sync-btn";
    syncBtn.className = "select-toggle sync-btn";
    syncBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg><span>Sync</span>`;

    const syncDropdown = document.createElement("div");
    syncDropdown.className = "folder-dropdown sync-dropdown";
    syncDropdown.innerHTML = `
      <button class="sync-dropdown-item" data-sync-mode="incremental" type="button">
        <span class="sync-dropdown-title">Fast</span>
        <span class="sync-dropdown-desc">Sync new bookmarks</span>
      </button>
      <button class="sync-dropdown-item" data-sync-mode="full" type="button">
        <span class="sync-dropdown-title">Full</span>
        <span class="sync-dropdown-desc">Scan and sync all bookmarks (Slower)</span>
      </button>
    `;
    syncDropdown.addEventListener("click", (e) => {
      e.stopPropagation();
      const item = e.target.closest("[data-sync-mode]");
      if (!item || syncBtn.disabled) return;
      syncDropdown.classList.remove("open");
      startSync(syncBtn, item.dataset.syncMode);
    });

    syncBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (syncBtn.disabled) return;
      closeOtherDropdowns(syncDropdown);
      syncDropdown.classList.toggle("open");
    });
    document.addEventListener("click", () => syncDropdown.classList.remove("open"));

    wireDropdownPill(syncBtn, syncDropdown);
    syncWrapper.appendChild(syncBtn);
    syncWrapper.appendChild(syncDropdown);
    wrap.appendChild(syncWrapper);
  }

  document.body.appendChild(wrap);

  // Select action bar
  const bar = document.createElement("div");
  bar.id = "select-bar";
  bar.className = "select-bar";
  bar.innerHTML = `
    <span id="select-count-label" class="select-count-label">0 selected</span>
    <button id="select-dl-btn" class="select-bar-btn select-bar-dl" disabled>Download</button>
    <span id="select-progress" class="select-progress" style="display:none"></span>
    <button class="select-bar-btn select-bar-cancel">Cancel</button>
  `;
  bar.querySelector(".select-bar-cancel").addEventListener("click", exitSelectMode);
  bar.querySelector("#select-dl-btn").addEventListener("click", downloadSelected);
  document.body.appendChild(bar);
};

const SUN_ICON = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>`;
const MOON_ICON = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;

export const createThemeToggle = (container) => {
  const btn = document.createElement("button");
  btn.id = "theme-toggle";
  btn.className = "folder-pill theme-toggle";
  btn.type = "button";
  btn.setAttribute("aria-label", "Toggle theme");

  const render = () => {
    btn.innerHTML = state.activeTheme === "light" ? MOON_ICON : SUN_ICON;
    btn.title = state.activeTheme === "light" ? "Switch to dark mode" : "Switch to light mode";
  };
  render();

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    applyTheme(state.activeTheme === "light" ? "dark" : "light");
    render();
  });

  container.appendChild(btn);
};

// Combined View menu: view style radios + field visibility checkboxes + column slider
export const createViewMenu = (container) => {
  const VIEW_MODES = [
    { value: "masonry", label: "Masonry", icon: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="10" rx="1.5"/><rect x="14" y="3" width="7" height="6" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/></svg>` },
    { value: "card", label: "Card", icon: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="8" rx="1.5"/><rect x="14" y="3" width="7" height="8" rx="1.5"/><rect x="3" y="14" width="7" height="8" rx="1.5"/><rect x="14" y="14" width="7" height="8" rx="1.5"/></svg>` },
    { value: "list", label: "List", icon: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="7" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="7" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/><line x1="7" y1="18" x2="21" y2="18"/></svg>` },
  ];

  const FIELD_LABELS = {
    media: "Media",
    author: "Author",
    text: "Tweet Text",
    stats: "Stats",
    date: "Date",
  };

  const VIEW_LABELS = {
    masonry: "Masonry",
    card: "Card",
    list: "List",
  };

  const wrapper = document.createElement("div");
  wrapper.className = "pill-wrapper";

  const pill = document.createElement("div");
  pill.id = "view-menu-pill";
  pill.className = "folder-pill view-menu-pill";
  pill.innerHTML = `
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <line x1="3" y1="6" x2="21" y2="6"/>
      <line x1="3" y1="12" x2="21" y2="12"/>
      <line x1="3" y1="18" x2="14" y2="18"/>
      <circle cx="14" cy="6" r="1.8" fill="currentColor" stroke="none"/>
      <circle cx="7" cy="12" r="1.8" fill="currentColor" stroke="none"/>
      <circle cx="17" cy="18" r="1.8" fill="currentColor" stroke="none"/>
    </svg>
    <span>View</span>
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><polyline points="3,4.5 6,7.5 9,4.5"/></svg>
  `;

  const dropdown = document.createElement("div");
  dropdown.className = "folder-dropdown view-menu-dropdown";
  // Prevent document-level click listener from closing the dropdown when
  // users toggle fields — individual items that SHOULD close it will still
  // do so explicitly via classList.remove("open").
  dropdown.addEventListener("click", (e) => e.stopPropagation());

  const buildDropdown = () => {
    dropdown.innerHTML = "";

    // --- View style section ---
    const styleSection = document.createElement("div");
    styleSection.className = "view-menu-section";
    styleSection.innerHTML = `<div class="view-menu-label">Style</div>`;

    const radioGroup = document.createElement("div");
    radioGroup.className = "view-radio-group";

    for (const mode of VIEW_MODES) {
      const radio = document.createElement("button");
      radio.className = `view-radio-item${state.activeView === mode.value ? " active" : ""}`;
      radio.dataset.view = mode.value;
      radio.innerHTML = `
        <span class="view-radio-indicator"></span>
        <span class="view-radio-icon">${mode.icon}</span>
        <span class="view-radio-label">${mode.label}</span>
      `;
      radio.addEventListener("click", (e) => {
        e.stopPropagation();
        if (mode.value === state.activeView) return;
        state.activeView = mode.value;
        saveViewState();
        buildDropdown(); // re-render dropdown for field labels
        rebuildGrid();
      });
      radioGroup.appendChild(radio);
    }
    styleSection.appendChild(radioGroup);
    dropdown.appendChild(styleSection);

    // --- Divider ---
    const divider1 = document.createElement("div");
    divider1.className = "view-menu-divider";
    dropdown.appendChild(divider1);

    // --- Field visibility section ---
    const fieldSection = document.createElement("div");
    fieldSection.className = "view-menu-section";
    fieldSection.innerHTML = `<div class="view-menu-label">Show in ${VIEW_LABELS[state.activeView]}</div>`;

    const fieldList = document.createElement("div");
    fieldList.className = "view-field-list";

    const currentFields = state.viewFields[state.activeView];
    for (const [key, label] of Object.entries(FIELD_LABELS)) {
      const fieldItem = document.createElement("label");
      fieldItem.className = "view-field-item";

      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "view-field-checkbox";
      checkbox.checked = currentFields[key];
      checkbox.addEventListener("change", (e) => {
        e.stopPropagation();
        state.viewFields[state.activeView][key] = checkbox.checked;
        saveViewState();
        rebuildGrid();
      });

      const labelSpan = document.createElement("span");
      labelSpan.className = "view-field-label";
      labelSpan.textContent = label;

      fieldItem.appendChild(checkbox);
      fieldItem.appendChild(labelSpan);
      fieldList.appendChild(fieldItem);
    }
    fieldSection.appendChild(fieldList);
    dropdown.appendChild(fieldSection);

    // --- Column slider (hidden for list view) ---
    if (state.activeView !== "list") {
      const divider2 = document.createElement("div");
      divider2.className = "view-menu-divider";
      dropdown.appendChild(divider2);

      const colSection = document.createElement("div");
      colSection.className = "view-menu-section";
      colSection.innerHTML = `
        <div class="view-menu-label view-menu-label--with-value">
          <span>Columns</span>
          <span class="view-menu-value">${CONFIG.COLS}</span>
        </div>
        <div class="view-menu-slider-wrap">
          <span class="view-menu-slider-val">2</span>
          <input id="col-slider" type="range" min="2" max="8" step="1" value="${CONFIG.COLS}">
          <span class="view-menu-slider-val">8</span>
        </div>
      `;

      const slider = colSection.querySelector("#col-slider");
      const valueEl = colSection.querySelector(".view-menu-value");
      const updateTrack = () => {
        const val = parseInt(slider.value, 10);
        const pct = ((val - 2) / 6) * 100;
        slider.style.background = `linear-gradient(to right, #5b9cf6 ${pct}%, rgba(var(--fg-rgb), 0.15) ${pct}%)`;
        if (valueEl) valueEl.textContent = val;
      };
      updateTrack();
      slider.addEventListener("input", () => {
        updateTrack();
        CONFIG.COLS = parseInt(slider.value, 10);
        saveViewState();
        rebuildGrid(false);
      });
      dropdown.appendChild(colSection);
    }
  };

  pill.addEventListener("click", (e) => {
    e.stopPropagation();
    buildDropdown();
    closeOtherDropdowns(dropdown);
    dropdown.classList.toggle("open");
  });
  document.addEventListener("click", () => dropdown.classList.remove("open"));

  wireDropdownPill(pill, dropdown);
  wrapper.appendChild(pill);
  wrapper.appendChild(dropdown);
  container.appendChild(wrapper);
};

export const createSortPill = (container) => {
  const sortOptions = [
    { value: "newest", label: "Newest" },
    { value: "oldest", label: "Oldest" },
    { value: "likes", label: "Most Liked" },
    { value: "bookmarks", label: "Most Bookmarked" },
    { value: "reposts", label: "Most Reposted" },
  ];

  const wrapper = document.createElement("div");
  wrapper.className = "pill-wrapper";

  const pill = document.createElement("div");
  pill.id = "sort-pill";
  pill.className = "folder-pill";
  pill.innerHTML = `<span id="sort-pill-label">${SORT_LABELS[state.activeSort]}</span><svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><polyline points="3,4.5 6,7.5 9,4.5"/></svg>`;

  const dropdown = document.createElement("div");
  dropdown.id = "sort-dropdown";
  dropdown.className = "folder-dropdown";

  wireDropdownPill(pill, dropdown);
  wrapper.appendChild(pill);
  wrapper.appendChild(dropdown);
  container.appendChild(wrapper);

  const buildDropdown = () => {
    dropdown.innerHTML = "";
    for (const opt of sortOptions) {
      const item = document.createElement("button");
      item.className =
        "folder-dropdown-item" + (opt.value === state.activeSort ? " active" : "");
      item.textContent = opt.label;
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        state.activeSort = opt.value;
        document.getElementById("sort-pill-label").textContent = opt.label;
        dropdown.classList.remove("open");
        saveViewState();
        rebuildGrid();
      });
      dropdown.appendChild(item);
    }
  };

  pill.addEventListener("click", (e) => {
    e.stopPropagation();
    buildDropdown();
    closeOtherDropdowns(dropdown);
    dropdown.classList.toggle("open");
  });

  document.addEventListener("click", () => dropdown.classList.remove("open"));
};

export const createFolderPill = (container) => {
  const wrapper = document.createElement("div");
  wrapper.className = "pill-wrapper";

  const pill = document.createElement("div");
  pill.id = "folder-pill";
  pill.className = "folder-pill";
  pill.innerHTML = `<span id="folder-pill-label">${escapeHtml(state.activeFolder)}</span><svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><polyline points="3,4.5 6,7.5 9,4.5"/></svg>`;

  const dropdown = document.createElement("div");
  dropdown.id = "folder-dropdown";
  dropdown.className = "folder-dropdown";

  wireDropdownPill(pill, dropdown);
  wrapper.appendChild(pill);
  wrapper.appendChild(dropdown);
  container.appendChild(wrapper);

  const buildDropdown = () => {
    dropdown.innerHTML = "";
    const options = ["All", ...state.folders.map((f) => f.name)];
    for (const name of options) {
      const item = document.createElement("button");
      item.className =
        "folder-dropdown-item" + (name === state.activeFolder ? " active" : "");
      item.textContent = name;
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        if (name === state.activeFolder) { dropdown.classList.remove("open"); return; }
        state.activeFolder = name;
        document.getElementById("folder-pill-label").textContent = name;
        dropdown.classList.remove("open");
        saveViewState();
        rebuildGrid();
      });
      dropdown.appendChild(item);
    }
  };

  pill.addEventListener("click", (e) => {
    e.stopPropagation();
    buildDropdown();
    closeOtherDropdowns(dropdown);
    dropdown.classList.toggle("open");
  });

  document.addEventListener("click", () => dropdown.classList.remove("open"));
};

// --- Electron-only UI ---

const updateSyncButtonState = (lastSyncAt) => {
  const btn = document.getElementById("sync-btn");
  if (!btn) return;
  const minutesSince = (Date.now() - new Date(lastSyncAt)) / 60000;
  if (minutesSince < 60) {
    const minutesLeft = Math.ceil(60 - minutesSince);
    btn.disabled = true;
    btn.querySelector("span").textContent = `Next sync in ${minutesLeft}m`;
    btn.title = `Last synced: ${new Date(lastSyncAt).toLocaleString()}`;
  } else {
    btn.title = `Last synced: ${new Date(lastSyncAt).toLocaleString()}`;
  }
};

// --- About modal ---

const ABOUT_MAKER = {
  name: "Hasan Aydın",
  role: "Product Designer & Indie Maker",
  tagline: "A visual desktop library that turns your X bookmarks into something you can actually browse, search and rediscover.",
  website: { label: "hasanaydin.co", href: "https://hasanaydin.co" },
};

let aboutModalEl = null;
const openAboutModal = () => {
  if (!aboutModalEl) {
    const isElectron = !!window.electronAPI?.isElectron;

    aboutModalEl = document.createElement("div");
    aboutModalEl.className = "about-modal";
    aboutModalEl.innerHTML = `
      <div class="about-modal-backdrop"></div>
      <div class="about-modal-panel" role="dialog" aria-labelledby="about-modal-title">
        <button class="about-modal-close" aria-label="Close">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>

        <header class="about-modal-header">
          <div class="about-modal-logo"><img src="assets/AppLogo.svg" alt="ColleX" draggable="false"></div>
          <div class="about-modal-version" id="about-modal-version">—</div>
        </header>

        ${ABOUT_MAKER.tagline ? `<p class="about-modal-tagline">${escapeHtml(ABOUT_MAKER.tagline)}</p>` : ""}

        <div class="about-modal-divider"></div>

        <section class="about-modal-section">
          <div class="about-modal-eyebrow">Made by</div>
          <div class="about-modal-name">${escapeHtml(ABOUT_MAKER.name)}</div>
          <div class="about-modal-role">${escapeHtml(ABOUT_MAKER.role)}</div>
          <button type="button" class="about-modal-link" id="about-modal-website">
            <span>${escapeHtml(ABOUT_MAKER.website.label)}</span>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="7" y1="17" x2="17" y2="7"/><polyline points="7 7 17 7 17 17"/></svg>
          </button>
        </section>

        ${isElectron ? `
          <div class="about-modal-divider"></div>
          <div class="about-modal-actions">
            <button class="about-modal-action" id="about-modal-update">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>
              <span>Check for Updates</span>
            </button>
          </div>
        ` : ""}

      </div>
    `;
    document.body.appendChild(aboutModalEl);

    const close = () => aboutModalEl.classList.remove("open");
    aboutModalEl.querySelector(".about-modal-close").addEventListener("click", close);
    aboutModalEl.querySelector(".about-modal-backdrop").addEventListener("click", close);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && aboutModalEl.classList.contains("open")) close();
    });

    // Event delegation on the panel — robust against nested SVG clicks and
    // makes sure handlers run even if individual nodes get re-rendered.
    const panel = aboutModalEl.querySelector(".about-modal-panel");
    panel.addEventListener("click", (e) => {
      const websiteBtn = e.target.closest("#about-modal-website");
      if (websiteBtn) {
        e.preventDefault();
        e.stopPropagation();
        const href = ABOUT_MAKER.website.href;
        try {
          if (isElectron && window.electronAPI?.openExternal) {
            window.electronAPI.openExternal(href);
          } else {
            window.open(href, "_blank", "noopener");
          }
        } catch (err) {
          console.error("[about] failed to open website:", err);
        }
        return;
      }

      const updateBtn = e.target.closest("#about-modal-update");
      if (updateBtn && isElectron) {
        e.preventDefault();
        e.stopPropagation();
        if (updateBtn.disabled) return;
        updateBtn.disabled = true;
        const labelEl = updateBtn.querySelector("span");
        const original = labelEl.textContent;
        labelEl.textContent = "Checking…";
        Promise.resolve(window.electronAPI.checkForUpdates())
          .finally(() => {
            labelEl.textContent = original;
            updateBtn.disabled = false;
          });
        return;
      }
    });

    if (isElectron) {

      window.electronAPI.getAppVersion?.()
        .then((v) => {
          const versionEl = aboutModalEl.querySelector("#about-modal-version");
          if (versionEl && v) versionEl.textContent = `Version ${v}`;
        })
        .catch(() => {});
    } else {
      const versionEl = aboutModalEl.querySelector("#about-modal-version");
      if (versionEl) versionEl.remove();
    }
  }
  requestAnimationFrame(() => aboutModalEl.classList.add("open"));
};

const generateColleXBackup = async (userInfo) => {
  const toast = showToast("Generating backup ZIP…", { tone: "progress", sticky: true });
  try {
    const zip = new window.JSZip();
    const bookmarks = state.allBookmarks || [];
    const folders = state.folders || [];

    let photosCount = 0;
    let videosCount = 0;
    let gifsCount = 0;

    for (const bm of bookmarks) {
      const imgs = bm.images || [];
      const hasPhoto = imgs.some(i => i.type === "photo" || (!i.type && i.url));
      const hasVideo = imgs.some(i => i.type === "video");
      const hasGif = imgs.some(i => i.type === "animated_gif");
      if (hasPhoto) photosCount++;
      if (hasVideo) videosCount++;
      if (hasGif) gifsCount++;
    }

    const metadata = {
      appName: "ColleX",
      version: "1.0.5",
      createdAt: new Date().toISOString(),
      account: {
        handle: userInfo?.handle || null,
        name: userInfo?.name || null,
        avatar: userInfo?.avatar || null,
      },
      stats: {
        totalBookmarks: bookmarks.length,
        photosCount,
        videosCount,
        gifsCount,
        foldersCount: folders.length,
      },
      lastSyncAt: userInfo?.lastSyncAt || null,
    };

    const dataPayload = {
      bookmarks,
      folders,
    };

    zip.file("bookmarks-data.json", JSON.stringify(dataPayload, null, 2));
    zip.file("metadata.json", JSON.stringify(metadata, null, 2));
    zip.file(
      "README.md",
      `# ColleX Backup\n\n- **App**: ColleX (X Bookmarks Library)\n- **Account**: @${metadata.account.handle || "unknown"} (${metadata.account.name || ""})\n- **Backup Date**: ${metadata.createdAt}\n- **Total Bookmarks**: ${bookmarks.length}\n- **Photos**: ${photosCount}\n- **Videos**: ${videosCount}\n- **GIFs**: ${gifsCount}\n- **Folders**: ${folders.length}\n\nThis archive contains your complete local X bookmarks database and library metadata.\n`
    );

    const zipBlob = await zip.generateAsync({ type: "blob", compression: "DEFLATE", compressionOptions: { level: 6 } });
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const handlePart = metadata.account.handle ? `_${metadata.account.handle}` : "";
    const filename = `ColleX_Backup${handlePart}_${timestamp}.zip`;

    const url = URL.createObjectURL(zipBlob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);

    toast.update("Backup ZIP downloaded successfully!", { tone: "success", duration: 4000 });
  } catch (err) {
    console.error("[backup] Failed to generate backup ZIP:", err);
    toast.update(`Backup failed: ${err.message}`, { tone: "error", duration: 6000 });
  }
};

// Builds the contents of the user dropdown, including the About + Disconnect items.
// Called both before /user-info resolves (no user info) and after (with user info).
const buildUserDropdown = (dropdown, userInfo) => {
  const hasUser = !!userInfo?.handle;
  dropdown.innerHTML = `
    ${hasUser ? `
      <div class="user-dropdown-info">
        ${userInfo.avatar ? `<img class="user-dropdown-avatar" src="${escapeHtml(userInfo.avatar)}" alt="">` : ""}
        <div>
          <div class="user-dropdown-name">${escapeHtml(userInfo.name || userInfo.handle)}</div>
          <div class="user-dropdown-handle">@${escapeHtml(userInfo.handle)}</div>
        </div>
      </div>
      <div class="user-dropdown-divider"></div>
    ` : ""}
    <button class="folder-dropdown-item user-backup-btn">Export Backup ZIP</button>
    <button class="folder-dropdown-item user-about-btn">About</button>
    <button class="folder-dropdown-item user-disconnect-btn">Disconnect account</button>
  `;

  dropdown.querySelector(".user-backup-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    dropdown.classList.remove("open");
    generateColleXBackup(userInfo);
  });
  dropdown.querySelector(".user-about-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    dropdown.classList.remove("open");
    openAboutModal();
  });
  dropdown.querySelector(".user-disconnect-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    dropdown.classList.remove("open");
    window.electronAPI.reLogin();
  });
};

// Renders the pill synchronously so it's visible on first paint, then
// enriches the dropdown with user info once /user-info resolves.
// Returns a promise that resolves after enrichment — callers awaiting user
// info (e.g. for sync-cooldown-aware auto-sync) can use it.
export const createUserPill = (container) => {
  const wrapper = document.createElement("div");
  wrapper.className = "pill-wrapper";

  const pill = document.createElement("div");
  pill.className = "folder-pill user-pill";
  pill.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>`;

  const dropdown = document.createElement("div");
  dropdown.className = "folder-dropdown user-dropdown";
  buildUserDropdown(dropdown, null);

  pill.addEventListener("click", (e) => {
    e.stopPropagation();
    closeOtherDropdowns(dropdown);
    dropdown.classList.toggle("open");
  });
  document.addEventListener("click", () => dropdown.classList.remove("open"));

  wireDropdownPill(pill, dropdown);
  wrapper.appendChild(pill);
  wrapper.appendChild(dropdown);
  container.appendChild(wrapper);

  return fetch("/user-info")
    .then((res) => res.json())
    .then((userInfo) => {
      if (userInfo?.handle) buildUserDropdown(dropdown, userInfo);
      if (userInfo?.lastSyncAt) updateSyncButtonState(userInfo.lastSyncAt);
    })
    .catch(() => {});
};

// --- Export Menu ---

const formatCount = (n) => {
  if (n == null) return null;
  if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "K";
  return String(n);
};

const buildMarkdown = (data) => {
  const now = new Date();
  const header = [
    "# X Bookmarks",
    "",
    `*Exported from ColleX on ${now.toISOString().slice(0, 10)} — ${data.length} bookmarks*`,
    "",
    "---",
    "",
  ].join("\n");

  const sections = data.map((bm) => {
    const cleanText = (bm.text || "").replace(/https?:\/\/t\.co\/\S+/g, "").trim();
    const date = bm.postedAt
      ? new Date(bm.postedAt).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })
      : "";

    const lines = [];
    const name = bm.authorName || bm.authorHandle || "Unknown";
    const handle = bm.authorHandle ? `[@${bm.authorHandle}](https://x.com/${bm.authorHandle})` : "";
    lines.push(`### ${name}${handle ? ` (${handle})` : ""}`);
    if (date) lines.push(`*${date}*`);
    lines.push("");

    if (cleanText) {
      // Quote each line of the tweet
      lines.push(cleanText.split("\n").map((l) => `> ${l}`).join("\n"));
      lines.push("");
    }

    // Inline media
    for (const img of bm.images || []) {
      if (img.type === "video" || img.type === "animated_gif") {
        if (img.videoUrl) lines.push(`[▶ Video](${img.videoUrl})`);
      } else if (img.url) {
        lines.push(`![](${img.url})`);
      }
    }
    if ((bm.images || []).length > 0) lines.push("");

    // Stats row
    const stats = [];
    const likes = formatCount(bm.likeCount);
    const reposts = formatCount(bm.repostCount);
    const bms = formatCount(bm.bookmarkCount);
    if (likes) stats.push(`**Likes:** ${likes}`);
    if (reposts) stats.push(`**Reposts:** ${reposts}`);
    if (bms) stats.push(`**Bookmarks:** ${bms}`);
    if (stats.length) lines.push(stats.join(" · "));

    if (bm.folders?.length) lines.push(`**Folders:** ${bm.folders.map((f) => `\`${f}\``).join(", ")}`);

    if (bm.url) lines.push(`[View on X](${bm.url})`);

    lines.push("", "---", "");
    return lines.join("\n");
  });

  return header + sections.join("\n");
};

const exportBookmarks = (format) => {
  const data = state.filteredBookmarks;
  if (!data.length) return;

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  let content = "";
  let type = "";
  let ext = "";

  if (format === "json") {
    content = JSON.stringify(data, null, 2);
    type = "application/json";
    ext = "json";
  } else if (format === "csv") {
    const fields = ["id", "authorName", "authorHandle", "text", "url", "postedAt", "likeCount", "repostCount", "bookmarkCount"];
    content = fields.join(",") + "\n";
    data.forEach(bm => {
      const row = fields.map(f => {
        let val = bm[f];
        if (val == null) val = "";
        val = String(val).replace(/"/g, '""');
        return `"${val}"`;
      });
      content += row.join(",") + "\n";
    });
    type = "text/csv;charset=utf-8;";
    ext = "csv";
  } else if (format === "md") {
    content = buildMarkdown(data);
    type = "text/markdown;charset=utf-8;";
    ext = "md";
  }

  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `bookmarks_export_${timestamp}.${ext}`;
  a.click();
  URL.revokeObjectURL(url);
};

export const createExportMenu = (container) => {
  const wrapper = document.createElement("div");
  wrapper.className = "pill-wrapper";

  const pill = document.createElement("div");
  pill.id = "export-pill";
  pill.className = "folder-pill";
  pill.innerHTML = `<span id="export-pill-label">Export</span><svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><polyline points="3,4.5 6,7.5 9,4.5"/></svg>`;

  const dropdown = document.createElement("div");
  dropdown.id = "export-dropdown";
  dropdown.className = "folder-dropdown";
  
  const buildDropdown = () => {
    dropdown.innerHTML = "";

    // Info: count of bookmarks that will be exported (reflects active filters)
    const count = state.filteredBookmarks.length;
    const total = state.allBookmarks.length;
    const isFiltered = count !== total;
    const info = document.createElement("div");
    info.className = "export-dropdown-info";
    info.textContent = isFiltered
      ? `Exporting ${count} of ${total} bookmarks (filtered)`
      : `Exporting all ${count} bookmarks`;
    dropdown.appendChild(info);

    // JSON Option
    const btnJson = document.createElement("button");
    btnJson.className = "folder-dropdown-item";
    btnJson.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:6px"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg> Export JSON`;
    btnJson.addEventListener("click", (e) => {
      e.stopPropagation();
      exportBookmarks("json");
      dropdown.classList.remove("open");
    });
    
    // CSV Option
    const btnCsv = document.createElement("button");
    btnCsv.className = "folder-dropdown-item";
    btnCsv.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:6px"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg> Export CSV`;
    btnCsv.addEventListener("click", (e) => {
      e.stopPropagation();
      exportBookmarks("csv");
      dropdown.classList.remove("open");
    });

    // Markdown Option — compatible with Obsidian, Notion import, Logseq, Bear
    const btnMd = document.createElement("button");
    btnMd.className = "folder-dropdown-item";
    btnMd.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right:6px"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 15V9l3 3 3-3v6"/><path d="M17 9v6"/><path d="M15 13l2 2 2-2"/></svg> Export Markdown`;
    btnMd.addEventListener("click", (e) => {
      e.stopPropagation();
      exportBookmarks("md");
      dropdown.classList.remove("open");
    });

    dropdown.appendChild(btnJson);
    dropdown.appendChild(btnCsv);
    dropdown.appendChild(btnMd);
  };

  pill.addEventListener("click", (e) => {
    e.stopPropagation();
    buildDropdown();
    closeOtherDropdowns(dropdown);
    dropdown.classList.toggle("open");
  });

  document.addEventListener("click", () => dropdown.classList.remove("open"));

  wireDropdownPill(pill, dropdown);
  wrapper.appendChild(pill);
  wrapper.appendChild(dropdown);
  container.appendChild(wrapper);
};
