// Interactive demo tabs & copy-to-clipboard buttons for Light Space website
document.querySelectorAll('.demo-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    document.querySelectorAll('.demo-tab').forEach(b => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.demo-pane').forEach(p => {
      p.classList.toggle('active', p.id === `pane-${target}`);
    });
  });
});

document.querySelectorAll('[data-copy]').forEach(btn => {
  btn.addEventListener('click', async () => {
    const text = btn.getAttribute('data-copy') || '';
    const original = btn.textContent;
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = '已复制';
    } catch {
      btn.textContent = '请手动复制';
    }
    setTimeout(() => {
      btn.textContent = original;
    }, 1600);
  });
});
