// Windows-only, out-of-process adapter for the native Cursor composer.
// One bounded request on stdin. Never accept selectors, key sequences or click coordinates.
using System;
using System.Diagnostics;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using E = System.Windows.Automation.AutomationElement;

partial class CursorWindow {
    const string Form = "composer-questionnaire-toolbar";
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 2000000 };
    static readonly Regex NewChat = new Regex(@"^(New (Agent|Chat)|新建(对话|聊天|智能体)|新对话)(\s*[\(\[].*)?$", RegexOptions.IgnoreCase);
    static readonly Regex Stop = new Regex(@"^(Stop( generating| agent| response)?|停止(生成|任务|回复)?)(\s*[\(\[].*)?$", RegexOptions.IgnoreCase);
    delegate bool Visitor(IntPtr w, IntPtr unused);
    [DllImport("user32.dll")] static extern bool EnumWindows(Visitor visitor, IntPtr unused);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr w);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll")] static extern bool GetUserObjectInformationW(IntPtr handle,int index,out int value,int size,out int needed);
    [DllImport("wtsapi32.dll")] static extern bool WTSQuerySessionInformationW(IntPtr server,int session,int info,out IntPtr buffer,out int size);
    [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr buffer);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint thread, uint other, bool attach);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, KeyInput[] inputs, int size);
    // x64 INPUT with the KEYBDINPUT member of the native union.
    [StructLayout(LayoutKind.Explicit,Size=40)]
    struct KeyInput {
        [FieldOffset(0)] public uint type;
        [FieldOffset(8)] public ushort key;
        [FieldOffset(10)] public ushort unicode;
        [FieldOffset(12)] public uint flags;
    }
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out int pid);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr w,StringBuilder s,int len);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr w,StringBuilder s,int len);

    public class Request {
        public string op {get;set;}
        public string target {get;set;}
        public string expected {get;set;}
        public string text {get;set;}
        public string stoppedPrompt {get;set;}
        public int index {get;set;}
        [ScriptIgnore] public bool submitAttempted;
    }
    class Fault:Exception { public Fault(string text):base(text){} }
    class DesktopRequired:Fault {
        public DesktopRequired():base("当前无法输入，消息尚未发送到 Cursor。请检查电脑是否已解锁。"){}
    }
    static void Require(bool value, string msg) { if(!value) throw new Fault(msg); }
    static string Hash(params object[] values) {
        using(var hash=SHA256.Create()) {
            return BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(Json.Serialize(values)))).Replace("-","").ToLowerInvariant();
        }
    }
    static string Id(E e) {return e==null?"":string.Join(".",e.GetRuntimeId());}
    static bool Has(E e,string css) {return e!=null && (e.Cached.ClassName??"").Split(' ').Contains(css);}
    static string Name(E e) {return e==null?"":(e.Cached.Name??"").Trim();}
    static IEnumerable<E> Walk(E e) {
        if(e==null||e.Cached.IsPassword)yield break;
        yield return e;
        var children=e.CachedChildren;
        if(children!=null)foreach(E child in children)foreach(E item in Walk(child))yield return item;
    }
    static IEnumerable<E> Shown(E e){return Walk(e).Where(n=>!n.Cached.IsOffscreen);}
    static E Only(IEnumerable<E> nodes) {
        var found=nodes.Take(2).ToArray();
        return found.Length==1?found[0]:null;
    }
    static string Read(E node){
        return string.Join(" ",Walk(node).Where(x=>x.Cached.ControlType==ControlType.Text).Select(Name).Where(s=>s.Length>0)).Trim();
    }
    // Agents exposes the send time as a sibling of the message body. Only
    // exclude that separate UI label, never edit a user's own timestamp text.
    static string ReadPrompt(E node) {
        var children=node.CachedChildren;
        if(children==null||children.Count<2)return Read(node);
        var last=children[children.Count-1];
        if(last.Cached.ControlType!=ControlType.Text||
           !Regex.IsMatch(Name(last),@"^(?:消息发送于|消息已发送于|訊息傳送於|已傳送訊息：|Message sent\b|Message envoyé\b|送信日時：).*\d",RegexOptions.IgnoreCase))return Read(node);
        var body=string.Join(" ",children.Cast<E>().Take(children.Count-1).Select(Read).Where(s=>s.Length>0)).Trim();
        return body.Length>0?body:Read(node);
    }
    static string Draft(string s){return (s??"").Replace("\r\n","\n").Replace('\r','\n').TrimEnd('\n');}
    static T Pattern<T>(E e, AutomationPattern pattern) where T:class {
        object p;
        return e!=null && e.TryGetCurrentPattern(pattern,out p)?p as T:null;
    }
    static void Invoke(E element){
        var invoke=Pattern<InvokePattern>(element,InvokePattern.Pattern);
        Require(invoke!=null && element.Current.IsEnabled && !element.Current.IsOffscreen,"该操作在 Cursor 中暂不可用，请检查窗口。");
        invoke.Invoke();
    }
    static bool Valid(IntPtr w,int id) {
        int pid; GetWindowThreadProcessId(w,out pid);
        return id==pid && IsWindowVisible(w);
    }
    class Host {
        public string target,title;
        public bool agentWindow;
        [ScriptIgnore] public IntPtr handle;
        [ScriptIgnore] public int pid;
    }
    static List<Host> Windows() {
        var rows=new List<Host>();
        var apps=new Dictionary<int,long>();
        foreach(var p in Process.GetProcessesByName("Cursor"))using(p){
            try {
                var info=p.MainModule.FileVersionInfo;
                if(string.Equals(info.OriginalFilename,"Cursor.exe",StringComparison.OrdinalIgnoreCase) &&
                   (info.CompanyName??"").IndexOf("Anysphere",StringComparison.OrdinalIgnoreCase)>=0)
                    apps.Add(p.Id,p.StartTime.ToFileTimeUtc());
            }catch(System.ComponentModel.Win32Exception){}catch(InvalidOperationException){}
        }
        EnumWindows(delegate(IntPtr w,IntPtr unused){
            int pid;GetWindowThreadProcessId(w,out pid);
            if(!apps.ContainsKey(pid)||!IsWindowVisible(w))return true;
            var s=new StringBuilder(512); GetClassName(w,s,512);
            if(s.ToString()!="Chrome_WidgetWin_1")return true;
            GetWindowText(w,s,512);
            var title=s.ToString().Trim();
            // The standalone Agents workbench has no project suffix. Debug builds
            // replace "Agents" with a middle dot and the CDP port.
            var match=Regex.Match(title,@"(?:^|\s+[-–—]\s+)(?:Cursor|Grok Build)(?<agent> Agents?(?: Window)?| · CDP \d{1,5}| v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?)?(?: \[.*\])?$",RegexOptions.IgnoreCase);
            if(!match.Success)return true;
            rows.Add(new Host{pid=pid,handle=w,title=title,agentWindow=match.Groups["agent"].Success,
                target="cursor:uia-"+Hash(pid,apps[pid],w.ToInt64()).Substring(0,24)});
            return true;
        },IntPtr.Zero);
        return rows;
    }
    static E Snapshot(Host h) {
        Require(Valid(h.handle,h.pid),"Cursor 窗口已变化。");
        var root=E.FromHandle(h.handle);
        Require(root.Current.ProcessId==h.pid,"Cursor 窗口已变化。");
        var cache=new CacheRequest{TreeScope=TreeScope.Subtree,TreeFilter=Automation.RawViewCondition};
        foreach(var prop in new[]{E.ClassNameProperty,E.NameProperty,E.ControlTypeProperty,E.IsEnabledProperty,E.IsOffscreenProperty,E.IsPasswordProperty})
            cache.Add(prop);
        return root.GetUpdatedCache(cache);
    }
    class Frame {
        public string stamp="",tab="",tabId="",prompt="",question="",hint="",text="",messageKey="",editorKey="";
        [ScriptIgnore] public string context="";
        public bool busy,stop,submit,freeform,minimized,available,keyboardAvailable;
        public string[] choices=new string[0];
        public int[] selected=new int[0];
        public object[] tabs=new object[0];
        [ScriptIgnore] public E[] options=new E[0],tabNodes=new E[0];
        [ScriptIgnore] public E ok,other,editor,run,halt,create;
    }
    static bool Selected(E e) {
        var p=Pattern<SelectionItemPattern>(e,SelectionItemPattern.Pattern);
        if(p!=null&&p.Current.IsSelected)return true;
        var t=Pattern<TogglePattern>(e,TogglePattern.Pattern);
        return (t!=null&&t.Current.ToggleState==ToggleState.On)||Has(e,"selected")||Has(e,"active")||
            Has(e,Form+"-option-selected")||Has(e,"checked")||Walk(e).Any(n=>Has(n,Form+"-option-letter-selected"));
    }
    static void Questionnaire(Frame f,E form) {
        var box=Only(Shown(form).Where(x=>Has(x,Form+"-scroll-container")));
        var rows=Walk(box).ToList();
        var first=rows.FindIndex(x=>Has(x,Form+"-question-number"));
        var last=rows.FindIndex(x=>Has(x,Form+"-option"));
        f.busy=true;
        f.hint="正在读取 Cursor 原生提问…";
        if(first<0||last<=first||rows.Count(x=>Has(x,Form+"-question-number"))!=1)return;
        var number=Walk(rows[first]).ToList();
        var title=string.Join(" ",rows.Skip(first+1).Take(last-first-1)
            .Where(x=>x.Cached.ControlType==ControlType.Text&&!number.Contains(x)).Select(Name)).Trim();
        var presets=rows.Where(x=>Has(x,Form+"-option")&&!Has(x,Form+"-option-freeform")).ToArray();
        var labels=presets.Select(Read).ToArray();
        var free=Only(rows.Where(x=>Has(x,Form+"-freeform-input")&&x.Cached.ControlType==ControlType.Edit));
        if(title.Length==0||title.Length>4000||labels.Length>50||labels.Any(x=>x.Length==0||x.Length>4000)||
           (labels.Length==0&&free==null))return;
        f.options=presets;f.choices=labels;f.question=title;f.other=free;
        f.freeform=free!=null;f.selected=Enumerable.Range(0,presets.Length).Where(i=>Selected(presets[i])).ToArray();
        f.ok=Only(Shown(form).Where(x=>Has(x,"composer-run-button")&&Regex.IsMatch(Read(x),@"^(Continue|Next|Submit|继续|下一步|提交)(\s|$)",RegexOptions.IgnoreCase)));
        f.submit=f.ok!=null;
        f.hint=f.submit?"选择后点「提交选择」，由 Cursor 继续。":"在 Cursor 中选择一项。";
    }
    // Agents has its own transcript, input and tab strip. Do not collect
    // arbitrary window text, activity groups, tool output or side panels.
    static Frame InspectAgents(Host host,List<E> all) {
        var f=new Frame();
        var tabs=all.Where(x=>x.Cached.ControlType==ControlType.TabItem&&Has(x,"ui-tab-system-tab")).ToArray();
        var active=Only(tabs.Where(Selected))??Only(tabs);
        f.tabNodes=tabs;
        f.tabs=tabs.Select(x=>(object)new{key=Hash(Id(x),Name(x)),title=Name(x),selected=x==active}).ToArray();
        f.tab=Name(active);
        var inputs=all.Where(x=>Has(x,"ui-prompt-input")).ToArray();
        var input=Only(inputs);
        var scope=Shown(input).ToList();
        var logs=all.Where(x=>Has(x,"mg-transcript-scroller")).ToArray();
        var log=Only(logs);
        var editor=Only(scope.Where(x=>x.Cached.ControlType==ControlType.Edit&&Has(x,"ui-prompt-input-editor__input")));
        f.editor=editor;
        f.tabId=Hash(host.target,Id(active??editor));
        bool ambiguous=inputs.Length>1||logs.Length>1||(tabs.Length>1&&active==null);
        var blocked=all.Skip(1).Any(x=>Has(x,"monaco-dialog")||Has(x,"monaco-dialog-box")||x.Cached.ControlType==ControlType.Window);
        if(ambiguous||blocked||editor==null) {
            f.hint=ambiguous?"请在 Cursor Agents 中只展开一个聊天。":
                blocked?"请先处理 Cursor Agents 的弹窗。":
                all.Any(x=>x.Cached.ControlType==ControlType.Button&&Regex.IsMatch(Name(x),@"^(Log In|Sign In|登录)$",RegexOptions.IgnoreCase))?
                    "请先在电脑上登录 Cursor Agents。":"请在 Cursor Agents 中打开聊天，等待输入框就绪。";
            f.stamp=Hash(host.target,f.tabId,f.hint);return f;
        }
        f.available=true;
        f.editorKey=Hash(host.target,Id(editor));
        f.create=Only(all.Where(x=>x.Cached.ControlType==ControlType.Button&&
            Regex.IsMatch(Name(x),@"^(New Chat|新建聊天|新对话)(\s*\(.*\))?$",RegexOptions.IgnoreCase)));
        // The very same button starts a voice call when the prompt is empty.
        // Check the accessible action again after filling, before invoking.
        var button=Only(scope.Where(x=>x.Cached.ControlType==ControlType.Button&&Has(x,"ui-prompt-input-submit-button")));
        if(Regex.IsMatch(Name(button),@"^(Send( message| prompt)?|发送(消息|提示)?)(\s*\(.*\))?$",RegexOptions.IgnoreCase))f.run=button;
        if(Regex.IsMatch(Name(button),@"^(Stop( generating| agent| response| chat)?|停止(生成|智能体|任务|回复)?|中止对话)(\s*\(.*\))?$",RegexOptions.IgnoreCase))f.halt=button;
        f.busy=f.stop=f.halt!=null;
        var forms=all.Where(x=>Has(x,Form)).ToArray();
        if(forms.Length==1)Questionnaire(f,forms[0]);
        else if(forms.Length>1||all.Any(x=>Has(x,"has-pending-questionnaire")||Has(x,"glass-questionnaire-tray"))){
            f.busy=true;f.hint="请在电脑上处理 Cursor Agents 当前提问。";
        }
        var nodes=log!=null?Walk(log).ToList():all;
        var human=nodes.FindLastIndex(x=>Has(x,"agent-transcript-row-human")||
            (log!=null&&x.Cached.ControlType==ControlType.Group&&Regex.IsMatch(Name(x),@"^(你|用户|You|User)$")));
        if(human>=0){
            f.prompt=ReadPrompt(nodes[human]);
            f.messageKey=Hash(host.target,Id(nodes[human]));
        }
        var blocks=nodes.Skip(human+1).Where(x=>Has(x,"agent-transcript-row-markdown")).Select(Read).Where(t=>t.Length>0);
        f.text=string.Join("\n\n",blocks);
        if(f.tab.Length==0)f.tab=f.prompt.Length>0?f.prompt.Substring(0,Math.Min(90,f.prompt.Length)):"Cursor Agents";
        f.context=Hash(host.target,f.tabId,Id(input),Id(editor),Id(log),f.tab,Id(f.halt),f.busy,
            f.question,f.choices,f.selected,f.submit,tabs.Select(Id).ToArray());
        f.stamp=Hash(f.context,f.prompt,f.messageKey);
        return f;
    }
    static Frame Inspect(Host host) {
        var f=new Frame();
        if(IsIconic(host.handle)){
            f.minimized=true; f.stamp=Hash(host.target,"minimized");return f;
        }
        var root=Snapshot(host);
        var all=Shown(root).ToList();
        if(host.agentWindow&&!all.Any(x=>Has(x,"composer-bar")))return InspectAgents(host,all);
        var bars=all.Where(x=>Has(x,"composer-bar")).ToList();
        var bar=Only(bars);
        var scope=Shown(bar).ToList();
        var tabs=all.Where(x=>x.Cached.ControlType==ControlType.TabItem&&Walk(x).Any(n=>Has(n,"composer-tab-label"))).ToArray();
        f.tabNodes=tabs;
        f.tabs=tabs.Select(x=>(object)new{key=Hash(Id(x),Name(x)),
            title=Name(Walk(x).First(n=>Has(n,"composer-tab-label"))),selected=Selected(x)}).ToArray();
        var active=Only(tabs.Where(Selected));
        var label=active!=null?Walk(active).FirstOrDefault(x=>Has(x,"composer-tab-label")):Only(all.Where(x=>Has(x,"composer-tab-label")));
        f.tab=Name(label);
        // Tab names can change when Cursor generates a title for a new chat.
        var identity=active??label??(tabs.Length==0?bar:null);
        if(identity!=null)f.tabId=Hash(host.target,Id(identity));
        f.create=Only(all.Where(x=>x.Cached.ControlType==ControlType.Button&&Has(x,"action-label")&&NewChat.IsMatch(Name(x))));
        f.available=bar!=null&&!all.Any(x=>Has(x,"monaco-dialog")||Has(x,"monaco-dialog-box"));
        if(!f.available) {
            f.hint=bars.Count>1?"请在电脑上只展开一个 Cursor 对话。":"请在电脑上打开 Cursor 聊天面板。";
            f.stamp=Hash(host.target,"unavailable",f.tab);return f;
        }
        f.editor=Only(scope.Where(x=>x.Cached.ControlType==ControlType.Edit&&Has(x,"aislash-editor-input")));
        var forms=scope.Where(x=>Has(x,Form)).ToArray();
        if(forms.Length==1)Questionnaire(f,forms[0]);
        else if(forms.Length>1||scope.Any(x=>Has(x,"has-pending-questionnaire"))) {
            f.busy=true;f.hint="请在电脑上展开当前问题。";
        }else{
            // Restrict send to the agent input area. Never use an approval or inline tool button.
            var inputBar=Only(scope.Where(x=>Has(x,"composer-bar-input-buttons")));
            f.run=Only(Shown(inputBar).Where(x=>x.Cached.ControlType==ControlType.Button&&
                Regex.IsMatch(Name(x),@"^(Send|发送)(\s*[\(\[].*)?$",RegexOptions.IgnoreCase)));
            f.halt=Only(scope.Where(x=>Has(x,"composer-stop-button")||Stop.IsMatch(Name(x))&&x.Cached.ControlType==ControlType.Button));
            f.busy=f.stop=f.halt!=null;
        }
        var visibleRows=scope.Where(x=>Has(x,"virtualized-composer-messages-row")).ToList();
        var human=visibleRows.FindLastIndex(x=>Walk(x).Any(n=>Has(n,"composer-human-message")));
        if(human>=0)f.prompt=ReadPrompt(Walk(visibleRows[human]).First(x=>Has(x,"composer-human-message")));
        var blocks=new List<string>();
        foreach(var row in visibleRows.Skip(human+1)) {
            var parts=Walk(row).ToList();
            if(parts.Any(x=>Regex.IsMatch(x.Cached.ClassName??"","thinking|reasoning|questionnaire|tool-call|work-group|activity-group")))continue;
            foreach(var part in parts.Where(x=>Has(x,"agent-transcript-row-markdown")||Has(x,"anysphere-markdown-container-root")||Has(x,"ui-markdown__paragraph"))){
                var text=Read(part);
                if(text.Length>0&&!blocks.Any(t=>t.Contains(text)))blocks.Add(text);
            }
        }
        f.text=string.Join("\n\n",blocks);
        var otherValue=f.other==null?null:Pattern<ValuePattern>(f.other,ValuePattern.Pattern);
        f.context=Hash(host.target,Id(bar),Id(label),f.tab,f.busy,Id(Only(forms)),f.question,f.choices,
            f.selected,f.submit,Id(f.editor),Id(f.halt),tabs.Select(x=>Id(x)).ToArray(),
            otherValue==null?"":otherValue.Current.Value);
        f.stamp=Hash(f.context,f.tabId,f.prompt);
        return f;
    }
    static string Value(E field) {
        var v=Pattern<ValuePattern>(field,ValuePattern.Pattern);
        Require(v!=null && !v.Current.IsReadOnly,"Cursor 输入框不可写。");
        return v.Current.Value??"";
    }
    static readonly int[] HeldKeys={1,2,4,16,17,18,91,92};
    // Check our own desktop, not the console user's. A disconnected RDP
    // session can still have a default desktop but cannot receive keystrokes.
    static bool KeyboardAvailable() {
        const int UOI_IO=6, WTSConnectState=8, WTS_CURRENT_SESSION=-1, WTSActive=0;
        int input,needed,size;
        var desk=GetThreadDesktop(GetCurrentThreadId());
        if(desk==IntPtr.Zero || !GetUserObjectInformationW(desk,UOI_IO,out input,4,out needed) || input==0)return false;
        IntPtr buffer;
        if(!WTSQuerySessionInformationW(IntPtr.Zero,WTS_CURRENT_SESSION,WTSConnectState,out buffer,out size))return false;
        try {return buffer!=IntPtr.Zero && size>=4 && Marshal.ReadInt32(buffer)==WTSActive;}
        finally {if(buffer!=IntPtr.Zero)WTSFreeMemory(buffer);}
    }
    static void RequireKeyboard() {if(!KeyboardAvailable())throw new DesktopRequired();}
    static bool InputFree() {return !HeldKeys.Any(key=>GetAsyncKeyState(key)<0);}
    static bool Focused(Host h,E field) {
        if(GetForegroundWindow()!=h.handle || !field.Current.HasKeyboardFocus)return false;
        var focused=E.FocusedElement;
        return focused!=null && Automation.Compare(focused,field) && GetForegroundWindow()==h.handle;
    }
    static void Activate(Host h,bool retry) {
        RequireKeyboard();
        var front=GetForegroundWindow();
        if(front==h.handle || SetForegroundWindow(h.handle) || !retry || front==IntPtr.Zero)return;
        // A background helper can be denied foreground activation. Share input
        // only during activation, never while polling UIA, selecting or typing.
        int unused;
        var other=GetWindowThreadProcessId(front,out unused);
        var self=GetCurrentThreadId();
        if(other==0 || self==other || GetForegroundWindow()!=front || !InputFree() ||
           !AttachThreadInput(self,other,true))return;
        try {
            if(GetForegroundWindow()==front && Valid(h.handle,h.pid) && !IsIconic(h.handle))
                SetForegroundWindow(h.handle);
        } finally { AttachThreadInput(self,other,false); }
    }
    static void RequestFocus(E field) {
        if(!KeyboardAvailable())return;
        try { field.SetFocus(); }
        catch(InvalidOperationException) { /* Electron can still be activating the window. */ }
        catch(COMException) { /* Check the actual focus before using keyboard input. */ }
    }
    const int FocusTimeout=2600;
    static bool AcquireFocus(Host h,E field,Stopwatch clock,int attempt) {
        Require(Valid(h.handle,h.pid) && !IsIconic(h.handle),"Cursor 窗口已变化，未发送。");
        while(!InputFree() && clock.ElapsedMilliseconds<FocusTimeout)Thread.Sleep(45);
        RequireKeyboard();
        if(!InputFree() || clock.ElapsedMilliseconds>=FocusTimeout)return false;
        if(!Focused(h,field)) {
            Activate(h,attempt==1);
            RequestFocus(field);
        }
        var until=Math.Min(FocusTimeout,clock.ElapsedMilliseconds+240+attempt*80);
        do {
            Thread.Sleep(40);
            if(InputFree() && Focused(h,field))return true;
        } while(clock.ElapsedMilliseconds<until);
        return false;
    }
    static void SelectDraft(E field,string existing) {
        // Only replace a verified range of the same editor. Never use a
        // global Select All or a clipboard operation.
        var pattern=Pattern<TextPattern>(field,TextPattern.Pattern);
        Require(pattern!=null && Draft(pattern.DocumentRange.GetText(-1))==existing,
            "无法核对已停止任务的草稿，未修改。");
        pattern.DocumentRange.Select();
        Thread.Sleep(100);
        var ranges=pattern.GetSelection();
        Require(ranges.Length==1 && Draft(ranges[0].GetText(-1))==existing,
            "未能选中已停止的任务草稿，未修改。");
    }
    static void TypeDraft(Host h,E field,string text,string existing,Func<E> checkEditor) {
        // Lexical may discard ValuePattern.SetValue. Only type literal text into
        // the verified foreground composer. Never inject Enter to submit.
        Require(!text.Any(c=>char.IsControl(c)&&c!='\n'&&c!='\r'),"输入含有不支持的控制字符。");
        var keys=new List<KeyInput>();
        foreach(char c in text.Replace("\r\n","\n").Replace('\r','\n')) {
            if(c=='\n'){
                keys.Add(new KeyInput{type=1,key=16});
                keys.Add(new KeyInput{type=1,key=13});
                keys.Add(new KeyInput{type=1,key=13,flags=2});
                keys.Add(new KeyInput{type=1,key=16,flags=2});
            } else {
                keys.Add(new KeyInput{type=1,unicode=c,flags=4});
                keys.Add(new KeyInput{type=1,unicode=c,flags=6});
            }
        }
        var input=keys.ToArray();
        if(!PrepareKeyboard(h,field,text,existing,checkEditor))return;
        RequireKeyboard();
        Require(Focused(h,field) && InputFree(),"输入窗口已变化，未发送。");
        Require(SendInput((uint)input.Length,input,40)==input.Length,"输入未完成，请检查电脑上的草稿。");
        Thread.Sleep(320);
    }
    static bool PrepareKeyboard(Host h,E field,string text,string existing,Func<E> checkEditor) {
        // Only retry before writing. A late SetValue can still complete while
        // waiting, but a partial SendInput or an uncertain submit must not repeat.
        RequireKeyboard();
        var clock=Stopwatch.StartNew();
        for(int attempt=0;attempt<5 && clock.ElapsedMilliseconds<FocusTimeout;attempt++) {
            if(Draft(Value(field))==Draft(text))return false;
            if(!AcquireFocus(h,field,clock,attempt))continue;
            var ready=checkEditor();
            var current=Draft(Value(ready));
            if(current==Draft(text))return false;
            Require(current==existing,"输入已变化，请检查电脑上的草稿。");
            if(!Focused(h,ready) || !InputFree())continue;
            RequireKeyboard();
            if(existing.Length>0)SelectDraft(ready,existing);
            Require(Draft(Value(ready))==existing,"输入已变化，请检查电脑上的草稿。");
            if(Focused(h,ready) && InputFree())return true;
        }
        RequireKeyboard();
        throw new Fault("暂时无法安全输入，消息未发送。");
    }
    static bool CanFill(string existing,string stoppedPrompt) {
        return existing.Length==0 || (!string.IsNullOrEmpty(stoppedPrompt) && existing==Draft(stoppedPrompt));
    }
    // UIA can set a value on a background control without changing foreground
    // windows. Some Electron editors ignore it, so read it back before submit.
    static void SetEmptyEditor(E field,string text,Func<E> checkEditor,bool interactive) {
        if(interactive && InputFree()) {
            RequestFocus(field);
            Thread.Sleep(100);
        }
        var editor=checkEditor();
        Require(Draft(Value(editor))=="","输入框已有内容，未修改。");
        var value=Pattern<ValuePattern>(editor,ValuePattern.Pattern);
        Require(value!=null && !value.Current.IsReadOnly,"Cursor 输入框不可写。");
        try { value.SetValue(text); }
        catch(InvalidOperationException) { /* Verify before trying literal input. */ }
        catch(COMException) { /* The provider may already have accepted the value. */ }
        for(int i=0;i<(interactive?3:10);i++){
            Thread.Sleep(80);
            if(i>=2 && Draft(Value(editor)).Length>0)break;
        }
    }
    // Some Cursor builds focus Lexical on SetValue but discard the value.
    // In a locked session only address Cursor's own focused window. Never
    // activate a window, send a shortcut, or switch the Windows desktop.
    [StructLayout(LayoutKind.Sequential)]
    struct GuiThreadInfo {
        public int size,flags;
        public IntPtr active,focus,capture,menuOwner,moveSize,caret;
        public int left,top,right,bottom;
    }
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread,ref GuiThreadInfo info);
    [DllImport("user32.dll")] static extern IntPtr SendMessageTimeoutW(IntPtr hwnd,uint msg,IntPtr value,
        IntPtr repeat,uint flags,uint timeout,out IntPtr result);

    static bool SessionLocked() {
        // WTSINFOEXW on x64: Level, aligned Data, then SessionId, SessionState and SessionFlags.
        const int WTS_CURRENT_SESSION=-1, WTSSessionInfoEx=25, WTSActive=0, WTS_SESSIONSTATE_LOCK=0;
        IntPtr buffer; int size;
        if(!WTSQuerySessionInformationW(IntPtr.Zero,WTS_CURRENT_SESSION,WTSSessionInfoEx,out buffer,out size))return false;
        try {
            return buffer!=IntPtr.Zero && size>=20 && Marshal.ReadInt32(buffer)==1 &&
                Marshal.ReadInt32(buffer,12)==WTSActive && Marshal.ReadInt32(buffer,16)==WTS_SESSIONSTATE_LOCK;
        } finally {if(buffer!=IntPtr.Zero)WTSFreeMemory(buffer);}
    }
    static bool OwnsComposer(Host h,E editor) {
        int pid;
        var thread=GetWindowThreadProcessId(h.handle,out pid);
        var info=new GuiThreadInfo{size=Marshal.SizeOf(typeof(GuiThreadInfo))};
        return thread!=0 && pid==h.pid && GetGUIThreadInfo(thread,ref info) && info.active==h.handle &&
            info.focus==h.handle && info.capture==IntPtr.Zero && info.menuOwner==IntPtr.Zero &&
            !IsIconic(h.handle) && editor.Current.HasKeyboardFocus && editor.Current.IsEnabled &&
            !editor.Current.IsOffscreen && !editor.Current.IsPassword && Valid(h.handle,h.pid);
    }
    static bool CanWriteLiteral(string text) {
        // A control character could submit or navigate. Defer multiline text
        // and long drafts to the existing verified interactive input path.
        return !string.IsNullOrWhiteSpace(text) && text.Length<=2048 && !text.Any(char.IsControl);
    }
    static bool TryLockedDraft(Host h,E field,string text,Func<E> checkEditor) {
        if(!CanWriteLiteral(text) || !SessionLocked() || !OwnsComposer(h,field))return false;
        var editor=checkEditor();
        var pattern=Pattern<TextPattern>(editor,TextPattern.Pattern);
        if(pattern==null || Draft(Value(editor))!="" || Draft(pattern.DocumentRange.GetText(-1))!="")return false;
        const uint WM_CHAR=0x0102, flags=0x01|0x02|0x20; // BLOCK, ABORTIFHUNG, ERRORONEXIT
        // Leave time for read-back and a definite failure before the worker timeout.
        var writing=Stopwatch.StartNew();
        foreach(char c in text) {
            // Once a write is attempted, any uncertainty must end this request.
            // Never enter the keyboard fallback or unlock queue with a partial draft.
            IntPtr result;
            Require(writing.ElapsedMilliseconds<5000 && !KeyboardAvailable() && OwnsComposer(h,editor) &&
                SendMessageTimeoutW(h.handle,WM_CHAR,new IntPtr(c),new IntPtr(1),flags,500,out result)!=IntPtr.Zero,
                "Cursor 输入中断，未提交。请检查草稿。");
        }
        for(int i=0;i<12;i++) {
            Thread.Sleep(75);
            if(Draft(Value(editor))==text && Draft(pattern.DocumentRange.GetText(-1))==text) {
                checkEditor();
                return true;
            }
        }
        throw new Fault("Cursor 未确认完整输入，未提交。请检查草稿。");
    }
    static void Fill(Host h,Frame before,string text,bool reply,string stoppedPrompt=null) {
        var field=reply?before.other:before.editor;
        Require(field!=null && field.Current.IsEnabled && !field.Current.IsOffscreen &&
            !string.IsNullOrWhiteSpace(text) && text.Length<=16000,"输入框不可用或内容为空。");
        var existing=Draft(Value(field));
        if(existing==Draft(text)) return;
        Require(CanFill(existing,stoppedPrompt),"电脑上有未发送的草稿，操作已取消。");
        Func<E> checkEditor=delegate {
            var ready=Inspect(h);
            Require(ready.available && SameDraftContext(before,ready,stoppedPrompt),"Cursor 会话已变化，未发送。");
            var editor=reply?ready.other:ready.editor;
            Require(editor!=null && Automation.Compare(field,editor) && editor.Current.IsEnabled &&
                !editor.Current.IsOffscreen && !editor.Current.IsPassword && Valid(h.handle,h.pid) && !IsIconic(h.handle),
                "Cursor 输入框已变化，未发送。");
            return editor;
        };
        if(existing.Length==0)SetEmptyEditor(field,text,checkEditor,KeyboardAvailable());
        if(Draft(Value(field))==existing) {
            if(!reply && existing.Length==0 && !KeyboardAvailable() && TryLockedDraft(h,field,text,checkEditor))return;
            RequireKeyboard();
            TypeDraft(h,field,text,existing,checkEditor);
        }
        Require(Draft(Value(field))==Draft(text),"未能核实输入内容，未提交。请检查电脑上的草稿。");
    }
    // Focusing the editor after Stop can make Cursor render the cancelled
    // prompt again. Only allow the last stopped phone task on the same tab.
    static bool SameDraftContext(Frame before,Frame ready,string stoppedPrompt) {
        return ready.stamp==before.stamp ||
            (before.tab.Length>0 && before.context==ready.context && ready.prompt.Length>0 &&
             ready.prompt==stoppedPrompt);
    }
    static object Dispatch(Request r) {
        var windows=Windows();
        if(r.op=="list")return windows;
        if(r.op=="openAgents"){
            var agents=windows.Where(x=>x.agentWindow).ToArray();
            if(agents.Length>0){
                if(agents.Length==1&&IsIconic(agents[0].handle)){
                    var pattern=Pattern<WindowPattern>(E.FromHandle(agents[0].handle),WindowPattern.Pattern);
                    Require(pattern!=null,"无法还原 Agents 窗口。");
                    pattern.SetWindowVisualState(WindowVisualState.Normal);
                }
                return "existing";
            }
            // Only the dedicated title-bar action can open the Agents window.
            // Never use a chat, account, confirmation or cloud-task action.
            foreach(var window in windows.Where(x=>!IsIconic(x.handle))){
                var button=Only(Shown(Snapshot(window)).Where(x=>x.Cached.ControlType==ControlType.Button&&
                    Has(x,"open-agents-window-button")&&x.Cached.IsEnabled));
                if(button==null)continue;
                Require(Valid(window.handle,window.pid),"Cursor 窗口已变化。");
                Invoke(button);
                return "requested";
            }
            return "waiting";
        }
        var h=windows.SingleOrDefault(i=>i.target==r.target);
        Require(h!=null,"Cursor 窗口已关闭。");
        var f=Inspect(h);
        if(r.op=="read"){f.keyboardAvailable=KeyboardAvailable();return f;}
        Require(f.stamp==r.expected,"窗口、会话或选项已变化，请重新核对。");
        if(r.op=="restore"&&f.minimized){
            var w=Pattern<WindowPattern>(E.FromHandle(h.handle),WindowPattern.Pattern);
            Require(w!=null,"无法恢复 Cursor 窗口。");
            w.SetWindowVisualState(WindowVisualState.Normal);
        }else if(r.op=="choose"&&r.index>=0&&r.index<f.options.Length) {
            Invoke(f.options[r.index]);
        }else if(r.op=="reply"&&f.freeform) {
            Fill(h,f,r.text,true);
        }else if(r.op=="submit"&&f.question!=""&&f.submit){
            Invoke(f.ok);
        }else if(r.op=="stop"&&f.stop&&f.question=="") {
            Invoke(f.halt);
        }else if(r.op=="switch"&&r.index>=0&&r.index<f.tabNodes.Length){
            var tab=f.tabNodes[r.index];
            Require(Hash(Id(tab),Name(tab))==r.text,"标签已变化，请重新打开会话列表。");
            var p=Pattern<SelectionItemPattern>(tab,SelectionItemPattern.Pattern);
            if(p!=null)p.Select();else Invoke(tab);
        }else if(r.op=="new"&&!f.busy) {
            Invoke(f.create);
        }else if(r.op=="send"&&f.available&&!f.busy&&f.question=="") {
            Fill(h,f,r.text,false,r.stoppedPrompt);
            var ready=Inspect(h);
            Require(ready.available && !ready.busy && ready.question=="" && SameDraftContext(f,ready,r.stoppedPrompt) &&
                ready.editor!=null && Automation.Compare(f.editor,ready.editor) && Valid(h.handle,h.pid) &&
                !IsIconic(h.handle) && Draft(Value(ready.editor))==Draft(r.text),
                "Cursor 对话或草稿已变化，未发送。");
            Require(ready.run!=null,"找不到 Cursor 发送按钮，已保留草稿。");
            r.submitAttempted=true;
            Invoke(ready.run);
        }else throw new Fault("当前会话不支持此操作。");
        Thread.Sleep(180);
        var result=Inspect(h);
        for(int i=0;i<4 && result.stamp==f.stamp && r.op!="reply";i++){
            Thread.Sleep(150);
            result=Inspect(h);
        }
        return result;
    }
    [MTAThread]
    static void Main() {
        Console.InputEncoding=new UTF8Encoding(false);
        Console.OutputEncoding=new UTF8Encoding(false);
        string line;
        while((line=Console.ReadLine())!=null) {
            Request request=null;
            try {
                request=Json.Deserialize<Request>(line);
                Console.WriteLine(Json.Serialize(new {ok=true,data=Dispatch(request)}));
            }
            catch(Fault err){
                bool notSubmitted=request!=null && request.op=="send" && !request.submitAttempted;
                Console.WriteLine(Json.Serialize(new{ok=false,error=err.Message,notSubmitted,
                    needsDesktop=notSubmitted && err is DesktopRequired}));
            }
            catch(Exception err){Console.WriteLine(Json.Serialize(new{ok=false,error="无法读取 Cursor 控件，请重试。"+err.GetType().Name}));}
        }
    }
}
