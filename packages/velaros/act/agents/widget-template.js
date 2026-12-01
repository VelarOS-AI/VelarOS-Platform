// 示例函数按需选用；定义函数不会执行。放入对应入口并显式调用，将需要的返回值交给 output。
import { show } from 'velaros:widget'
// velarosWidget.state 是这张卡保存的 JSON 对象，初次为 null；setState 替换快照。主题随 prefers-color-scheme。
async function chart() {
  return show({title:'两周访问量',key:'weekly-visits',height:220,code:`
<style>
  :root { color-scheme: light dark; color: CanvasText; font: 15px system-ui; }
  label, #bars { display: grid; gap: 8px; }
  #bars { margin: 14px 0 0; }
  #bars > div { display: grid; grid-template-columns: 5em 1fr 4ch; gap: 8px; align-items: center; }
  meter { width: 100%; }
</style>
<label>统计周期<select id="week"><option value="current">本周</option><option value="previous">上周</option></select></label>
<div id="bars">
  <div><span>产品页</span><meter aria-label="产品页" min="0" max="100"></meter><output></output></div>
  <div><span>帮助页</span><meter aria-label="帮助页" min="0" max="100"></meter><output></output></div>
</div>
<script>
  const visits = { current: [76, 57], previous: [62, 48] };
  const week = document.querySelector('#week');
  const savedWeek = window.velarosWidget.state?.week;
  if (savedWeek === 'previous') week.value = savedWeek;
  function draw() {
    document.querySelectorAll('#bars > div').forEach((row, index) => {
      const value = visits[week.value][index];
      row.querySelector('meter').value = value;
      row.querySelector('output').textContent = value;
    });
  }
  week.addEventListener('change', () => {
    draw();
    window.velarosWidget.setState({ week: week.value });
  });
  draw();
</script>`})
}

async function followUp() {
  return show({title:'访问量',code:'<button onclick="sendPrompt(\'请分析访问量变化的原因\')">分析变化原因</button>'})
}
