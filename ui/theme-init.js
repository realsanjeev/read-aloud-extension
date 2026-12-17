// Applies the last theme before first paint; storage.sync answers too late and the page would flash.
document.documentElement.dataset.theme = localStorage.getItem('theme') || 'auto';
