(function () {
  try {
    var t = window.localStorage.getItem("nullspace.theme");
    document.documentElement.setAttribute("data-theme", t === "dark" ? "dark" : "light");
  } catch (_e) {
    document.documentElement.setAttribute("data-theme", "light");
  }
})();
