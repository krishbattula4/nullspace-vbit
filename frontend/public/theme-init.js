(function () {
  try {
    var t = window.localStorage.getItem("nullspace.theme");
    document.documentElement.setAttribute("data-theme", t === "light" ? "light" : "dark");
  } catch (_e) {
    document.documentElement.setAttribute("data-theme", "dark");
  }
})();
