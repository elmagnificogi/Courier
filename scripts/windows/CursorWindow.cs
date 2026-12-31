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
        public Review review {get;set;}
        public string op {get;set;}
        public string target {get;set;}
        public string expected {get;set;}
        public string text {get;set;}
        public string stoppedPrompt {get;set;}
        public int index {get;set;}
        public bool preview {get;set;}
        [ScriptIgnore] public bool submitAttempted;
    }
    public class Review {
        public string commandHash {get;set;}
        public string key {get;set;}
        public string action {get;set;}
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
    // Inspect only live status labels, never the contents of thought panels.
    // A collapsed past "Thought for..." or a paragraph saying "Thinking"
    // must not keep a later turn active.
    static bool ThinkingStatus(E e) {
        if(e.Cached.IsOffscreen || e.Cached.IsPassword ||
           !Regex.IsMatch(e.Cached.ClassName??"", @"(?:^|[\s_-])(?:thinking|reasoning|status)(?:[\s_-]|$)",RegexOptions.IgnoreCase)) return false;
        return new[]{e}.Concat(Shown(e).Where(x=>x.Cached.ControlType==ControlType.Text))
            .Any(x=>Regex.IsMatch(Name(x),@"^(?:Thinking|Reasoning|正在思考|思考中|正在推理|推理中)\s*(?:\.{1,3}|…+)?$",RegexOptions.IgnoreCase));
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
        return CachedTree(root);
    }
    static E CachedTree(E root) {
        var cache=new CacheRequest{TreeScope=TreeScope.Subtree,TreeFilter=Automation.RawViewCondition};
        foreach(var prop in new[]{E.ClassNameProperty,E.NameProperty,E.ControlTypeProperty,E.IsEnabledProperty,E.IsOffscreenProperty,E.IsPasswordProperty})
            cache.Add(prop);
        return root.GetUpdatedCache(cache);
    }
    class Frame {
        public string reviewKey;
        [ScriptIgnore] public string agentCommand;
        public string usageLabel="";
        public bool pendingDraft;
        public object sendTiming;
        [ScriptIgnore] public E allowOnce,skipOnce;
        public string stamp="",tab="",tabId="",prompt="",question="",hint="",text="",messageKey="",editorKey="";
        public string formState="";
        [ScriptIgnore] public string context="";
        public bool busy,stop,thinking,submit,freeform,minimized,available,keyboardAvailable;
        public string[] choices=new string[0];
        public int[] selected=new int[0];
        public object[] tabs=new object[0],sidebar;
        public bool sidebarIncomplete;
        public string activeChatKey;
        public int queueCount;
        public string[] queueLabels=new string[0];
        [ScriptIgnore] public E queueButton;
        [ScriptIgnore] public E sidebarRoot;
        [ScriptIgnore] public E[] options=new E[0],tabNodes=new E[0];
        public int[] freeformGroups,customAnswered=new int[0];
        public int freeformGroup;
        [ScriptIgnore] public string formKey="";
        [ScriptIgnore] public string[] answers=new string[0];
        [ScriptIgnore] public E[] fields=new E[0];
        [ScriptIgnore] public E ok,editor,run,halt,create;
    }
    static bool Selected(E e) {return Selected(e,true);}
    static bool Selected(E e,bool allowActive) {
        var p=Pattern<SelectionItemPattern>(e,SelectionItemPattern.Pattern);
        if(p!=null&&p.Current.IsSelected)return true;
        var t=Pattern<TogglePattern>(e,TogglePattern.Pattern);
        return (t!=null&&t.Current.ToggleState==ToggleState.On)||Has(e,"selected")||(allowActive&&Has(e,"active"))||
            Has(e,Form+"-option-selected")||Has(e,"checked")||Walk(e).Any(n=>Has(n,Form+"-option-letter-selected"));
    }
    static string Caption(E node) {
        var text=Read(node);
        return text.Length>0?text:Name(node);
    }
    static void Questionnaire(Frame f,E form) {
        // Include scrolled-out questions. Only the active questionnaire may supply controls.
        var rows=Walk(form).ToList();
        f.busy=true;
        f.hint="未能识别完整的 Cursor 问卷，正在重新读取。";
        var starts=Enumerable.Range(0,rows.Count).Where(i=>Has(rows[i],Form+"-question-number")).ToArray();
        f.formState="groups="+starts.Length+" options="+rows.Count(x=>Has(x,Form+"-option"))+
            " other="+rows.Count(x=>Has(x,Form+"-option-freeform"))+" buttons="+rows.Count(x=>Has(x,"composer-run-button"));
        if(starts.Length==0||starts.Length>50||rows.Take(starts[0]).Any(x=>Has(x,Form+"-option")))return;
        var multi=starts.Length>1;
        var fields=new E[starts.Length];
        var answers=new string[starts.Length];
        var writable=new List<int>();
        var custom=new List<int>();
        int firstMissing=0;
        var titles=new List<string>();
        var options=new List<E>();
        var labels=new List<string>();
        var selected=new List<int>();
        var complete=true;
        // Keep labels, accessible nodes and selection indices in the same order.
        for(var i=0;i<starts.Length;i++){
            int begin=starts[i],end=i+1<starts.Length?starts[i+1]:rows.Count;
            var group=rows.GetRange(begin,end-begin);
            var first=group.FindIndex(x=>Has(x,Form+"-option")||Has(x,Form+"-freeform-input"));
            if(first<=0){f.formState+=" missing-option";return;}
            var number=Walk(group[0]).ToList();
            var title=string.Join(" ",group.Skip(1).Take(first-1)
                .Where(x=>x.Cached.ControlType==ControlType.Text&&!number.Contains(x)).Select(Name)).Trim();
            if(title.Length==0){f.formState+=" missing-title";return;}
            titles.Add(multi?(i+1)+". "+title:title);
            var items=group.Where(x=>Has(x,Form+"-option")).ToArray();
            var presets=items.Where(x=>!Has(x,Form+"-option-freeform")&&!Walk(x).Any(n=>Has(n,Form+"-freeform-input"))).ToArray();
            var others=items.Except(presets).ToArray();
            var free=Only(group.Where(x=>Has(x,Form+"-freeform-input")).SelectMany(Walk)
                .Where(x=>x.Cached.ControlType==ControlType.Edit).Distinct());
            if(others.Length>1||free!=null&&others.Length==1&&!Walk(others[0]).Any(x=>Id(x)==Id(free))){
                f.formState+=" ambiguous-field";return;
            }
            var value=free==null?null:Pattern<ValuePattern>(free,ValuePattern.Pattern);
            var raw=value==null?"":value.Current.Value??"";
            var marked=others.Any(x=>Selected(x,false)) || (others.Length==0 && free!=null && Selected(free,false));
            fields[i]=free;
            if((presets.Length==0&&free==null)||options.Count+presets.Length>50){
                f.formState+=" unsupported-options";return;
            }
            var seen=new HashSet<string>();
            var offset=options.Count;
            var answered=false;
            foreach(var preset in presets){
                var label=Caption(preset);
                if(label.Length==0||(multi&&!seen.Add(label))){f.formState+=" ambiguous-label";return;}
                labels.Add(multi?"第 "+(i+1)+" 题 · "+label:label);
                if(Selected(preset,false)){selected.Add(options.Count);answered=true;}
                options.Add(preset);
            }
            // Never expose a desktop draft. Only an empty, writable, unique
            // Other field may be targeted. A blank focused field is not an answer.
            if(value!=null && !value.Current.IsReadOnly && free.Cached.IsEnabled && raw.Length==0)
                writable.Add(i+1);
            bool filled=!string.IsNullOrWhiteSpace(raw) && (marked||presets.Length==0);
            if(filled)custom.Add(i+1);
            answered=filled || (answered && !marked);
            if(!answered&&firstMissing==0)firstMissing=i+1;
            answers[i]=Hash(Id(free),raw,marked,selected.Where(x=>x>=offset).ToArray());
            complete&=answered;
        }
        var question=string.Join("\n",titles);
        if(question.Length>4000||labels.Any(x=>x.Length>4000))return;
        f.options=options.ToArray();f.choices=labels.ToArray();f.question=question;
        f.fields=fields;f.answers=answers;f.selected=selected.ToArray();f.customAnswered=custom.ToArray();
        if(multi)f.freeformGroups=writable.ToArray();
        // Unscoped replies from older phones always use the announced question.
        f.freeformGroup=!multi&&writable.Contains(1)?1:writable.Contains(firstMissing)?firstMissing:0;
        f.freeform=f.freeformGroup>0;
        f.formKey=Hash(Id(form),starts.Select(i=>Id(rows[i])).ToArray(),question,f.choices,f.options.Select(Id).ToArray());
        f.ok=Only(Shown(form).Where(x=>Has(x,"composer-run-button")&&Regex.IsMatch(Caption(x),@"^(Continue|Next|Submit|继续|下一步|提交(?:选择|答案)?)(\s|$)",RegexOptions.IgnoreCase)));
        f.submit=f.ok!=null&&complete&&f.ok.Cached.IsEnabled;
        f.formState+=" ready="+labels.Count+" fields="+fields.Count(x=>x!=null)+" writable="+writable.Count+" submit="+(f.ok!=null?1:0);
        f.hint=f.submit?"请核对答案后点「提交选择」。":complete?"等待 Cursor 确认。":
            multi&&f.freeform?"底部输入框回答第 "+firstMissing+" 题。":multi?"请按题号逐题回答。":
            f.freeform?"可以直接填写自己的方案。":"请选择一项。";
        if(custom.Count>0)f.hint=(multi?"第 "+string.Join("、",custom)+" 题已自填。":"已填写自定义答案。")+f.hint;
    }
    static bool SameReplyTarget(Frame before,Frame next,int slot) {
        if(slot<0 || slot>=before.fields.Length || !next.available || next.minimized ||
            before.tabId!=next.tabId || before.prompt!=next.prompt || before.messageKey!=next.messageKey ||
            before.formKey.Length==0 || before.formKey!=next.formKey || before.fields.Length!=next.fields.Length ||
            before.fields[slot]==null || Id(before.fields[slot])!=Id(next.fields[slot]))return false;
        for(int i=0;i<before.answers.Length;i++)if(i!=slot&&before.answers[i]!=next.answers[i])return false;
        return true;
    }
    // Agents has its own transcript, input and tab strip. Do not collect
    // arbitrary window text, activity groups, tool output or side panels.
    // ComposerUsageStatusBar's clickable span is separate from the context gauge.
    // Never search arbitrary text nodes for percentages.
    static string UsageLabel(List<E> all) {
        var bars=all.Where(x=>Has(x,"transition-colors")&&Has(x,"duration-100")&&
            Has(x,"hover:text-[var(--cursor-text-primary)]")&&!x.Cached.IsOffscreen);
        var labels=bars.Select(Read).Where(s=>s.Length>0&&s.Length<=200&&s.Contains("%")).Take(2).ToArray();
        return labels.Length==1?labels[0]:"";
    }
    // Glass exposes a "Queued N" pill even when the list is collapsed.
    // Only accept the queue listbox/options or the older toolbar classes.
    // Never flatten the transcript, editable draft or action controls.
    static void AgentQueue(Frame f,List<E> all,E transcript=null) {
        var button=Only(all.Where(x=>x.Cached.ControlType==ControlType.Button &&
            Regex.IsMatch(Name(x),@"^(?:Queued|已排队|排队中|队列)\s*([1-9]\d{0,3})$",RegexOptions.IgnoreCase)));
        if(button!=null&&!Walk(f.sidebarRoot).Contains(button)&&!Walk(transcript).Contains(button)) {
            f.queueButton=button;
            f.queueCount=int.Parse(Regex.Match(Name(button),@"\d+$").Value);
        }
        var list=Only(all.Where(IsQueueList));
        if(list==null||Walk(f.sidebarRoot).Contains(list)||Walk(transcript).Contains(list))return;
        var legacy=Has(list,"composer-toolbar-queue-item-list");
        var rows=Walk(list).Where(x=>legacy?Has(x,"composer-toolbar-queue-item"):
            x.Cached.ControlType==ControlType.ListItem).Take(9999).ToArray();
        QueueRows(f,rows,legacy);
    }
    static bool IsQueueList(E x) {
        return Has(x,"composer-toolbar-queue-item-list") ||
            (x.Cached.ControlType==ControlType.List && Regex.IsMatch(Name(x),
                @"^(?:Queued messages|排队中的消息|排队消息|已排队的消息|消息队列)$",RegexOptions.IgnoreCase));
    }
    static void QueueRows(Frame f,E[] rows,bool legacy) {
        if(f.queueCount==0)f.queueCount=rows.Length;
        // During an animation the header and list can belong to different renders.
        if(f.queueCount!=rows.Length)return;
        f.queueLabels=rows.Take(50).Select(row=>{
            if(Has(row,"editing")||Walk(row).Any(n=>n.Cached.ControlType==ControlType.Edit))return "";
            var label=legacy?string.Join(" ",QueueText(row)).Trim():Name(row);
            if(label.Length==0&&row.Cached.ControlType==ControlType.ListItem&&
                !Walk(row).Any(n=>n.Cached.ControlType==ControlType.Button))label=Name(row);
            return label.Length>1000?label.Substring(0,999)+"…":label;
        }).ToArray();
    }
    static IEnumerable<string> QueueText(E node) {
        if(node.Cached.IsPassword||node.Cached.ControlType==ControlType.Button||
            Has(node,"composer-toolbar-queue-item-actions")||Has(node,"composer-toolbar-queue-item-indicator"))yield break;
        if(node.Cached.ControlType==ControlType.Text) {
            var label=Name(node);
            if(label.Length>0)yield return label;
            yield break;
        }
        if(node.CachedChildren!=null)foreach(E child in node.CachedChildren)
            foreach(var part in QueueText(child))yield return part;
    }
    // The IDE uses a toolbar section inside the active composer, not the
    // standalone Agents pill. Never search the transcript or the editable body.
    static IEnumerable<E> ToolbarNodes(E node) {
        if(node==null||node.Cached.IsPassword||node.Cached.ControlType==ControlType.Edit||
            Has(node,"virtualized-composer-messages-row")||Has(node,"aislash-editor-input")||
            Has(node,Form)||Has(node,"composer-human-message"))yield break;
        if(!node.Cached.IsOffscreen)yield return node;
        if(node.CachedChildren!=null)foreach(E child in node.CachedChildren)
            foreach(var part in ToolbarNodes(child))yield return part;
    }
    static readonly Regex IdeQueueTitle=new Regex(
        @"^(?:([1-9]\d{0,3})\s*(?:Queued(?:\s+Messages?)?|条(?:消息)?已排队|条排队消息|已排队)|(?:已排队|排队中|队列)\s*([1-9]\d{0,3})(?:\s*条(?:消息)?)?)$",RegexOptions.IgnoreCase);
    static void IdeQueue(Frame f,E bar) {
        var nodes=ToolbarNodes(bar).ToList();
        var headers=nodes.Where(x=>Has(x,"composer-toolbar-section-header")||Has(x,"composer-toolbar-section-header-label"))
            .Select(x=>new{node=x,match=IdeQueueTitle.Match(Caption(x))}).Where(x=>x.match.Success).ToArray();
        foreach(var header in headers) {
            var count=int.Parse(header.match.Groups[1].Value+header.match.Groups[2].Value);
            if(f.queueCount!=0&&f.queueCount!=count){f.queueCount=0;f.queueButton=null;return;}
            f.queueCount=count;
            if(Has(header.node,"composer-toolbar-section-header"))f.queueButton=header.node;
        }
        // Text submissions and queued question responses can have separate lists.
        // Chromium can expose just the listbox and accessible option names.
        var rows=nodes.Where(IsQueueList).SelectMany(Walk)
            .Where(x=>Has(x,"composer-toolbar-queue-item")||x.Cached.ControlType==ControlType.ListItem)
            .Take(9999).ToArray();
        QueueRows(f,rows,true);
    }
    static Frame InspectAgents(Host host,List<E> all) {
        var f=new Frame();
        f.usageLabel=UsageLabel(all);
        f.sidebarRoot=Only(all.Where(x=>Has(x,"ui-sidebar")));
        var tabs=all.Where(x=>x.Cached.ControlType==ControlType.TabItem&&Has(x,"ui-tab-system-tab")).ToArray();
        var active=Only(tabs.Where(Selected))??Only(tabs);
        f.tabNodes=tabs;
        f.tabs=tabs.Select(x=>(object)new{key=Hash(Id(x),Name(x)),title=Name(x),selected=x==active}).ToArray();
        f.tab=Name(active);
        f.activeChatKey=ActiveChatKey(host,f.sidebarRoot,f.tab);
        // 3.37.7 exposes the editor and submit control under this container,
        // without the old wrapper. Scope both to the same unique composer.
        var inputs=all.Where(x=>Has(x,"ui-prompt-input")).ToArray();
        if(inputs.Length==0)inputs=all.Where(x=>Has(x,"ui-prompt-input__container")).ToArray();
        var input=Only(inputs);
        var scope=Shown(input).ToList();
        var logs=all.Where(x=>Has(x,"mg-transcript-scroller")).ToArray();
        bool react=logs.Length==0;
        if(react)logs=all.Where(x=>Has(x,"composer-react-transcript-root")).ToArray();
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
        if(active!=null)AgentQueue(f,all,log);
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
            f.formState="agents forms="+forms.Length;
            f.busy=true;f.hint="请在电脑上处理 Cursor Agents 当前提问。";
        }
        var nodes=log!=null?Walk(log).ToList():all;
        var human=nodes.FindLastIndex(x=>Has(x,"agent-transcript-row-human")||
            (react&&log!=null&&Has(x,"ui-agent-transcript-human-bubble"))||
            (log!=null&&x.Cached.ControlType==ControlType.Group&&Regex.IsMatch(Name(x),@"^(你|用户|You|User)$")));
        if(human>=0){
            f.prompt=ReadPrompt(nodes[human]);
            f.messageKey=Hash(host.target,Id(nodes[human]));
        }
        // React also mirrors the last reply in a status region and renders
        // tool details with markdown. Read only top-level assistant paragraphs.
        var tailNodes=nodes.Skip(human+1);
        f.thinking=f.busy && human>=0 && log!=null && tailNodes.Any(ThinkingStatus);
        var blocks=react&&log!=null
            ? tailNodes.Where(x=>Has(x,"composer-react-virtual-plane-row")&&x.CachedChildren!=null)
                .SelectMany(x=>x.CachedChildren.Cast<E>()).Where(x=>Has(x,"ui-markdown__paragraph")).Select(Read).Where(t=>t.Length>0)
            : tailNodes.Where(x=>Has(x,"agent-transcript-row-markdown")).Select(Read).Where(t=>t.Length>0);
        f.text=string.Join("\n\n",blocks);
        if(f.tab.Length==0)f.tab=f.prompt.Length>0?f.prompt.Substring(0,Math.Min(90,f.prompt.Length)):"Cursor Agents";
        f.context=Hash(host.target,f.tabId,Id(input),Id(editor),Id(log),f.tab,Id(f.halt),f.busy,
            f.question,f.choices,f.selected,f.submit,tabs.Select(Id).ToArray(),f.formKey,f.answers,f.freeformGroups,f.freeform,Id(f.ok));
        f.stamp=Hash(f.context,f.prompt,f.messageKey);
        if(log!=null && human>=0 && !string.IsNullOrEmpty(f.messageKey) && f.question=="" && f.formState=="") {
            // Only the single native shell card after this turn's human row.
            // Commands never appear in a normal frame or phone history.
            var tail=nodes.Skip(human+1).ToList();
            var run=Only(tail.Where(x=>Has(x,"ui-shell-tool-call__run-btn")&&!x.Cached.IsOffscreen));
            var skip=Only(tail.Where(x=>Has(x,"ui-shell-tool-call__skip-btn")&&!x.Cached.IsOffscreen));
            if(run!=null&&skip!=null) {
                f.busy=true; f.stop=false;
                var panel=Only(tail.Where(x=>!x.Cached.IsOffscreen&&x.Cached.ControlType==ControlType.Group&&
                    x.CachedChildren!=null&&x.CachedChildren.Cast<E>().Contains(run)&&x.CachedChildren.Cast<E>().Contains(skip)));
                if(panel!=null&&!Walk(panel).Any(UnsafeReviewNode)) {
                    var code=Only(panel.CachedChildren.Cast<E>().Where(x=>ShellText(x)!=null));
                    var value=code==null?null:ShellText(code);
                    if(!String.IsNullOrWhiteSpace(value)&&value.Length<=16000&&!value.Contains("…")&&!value.EndsWith("...")) {
                        TerminalReview(f,log,CommandHash(value),panel);
                        if(f.reviewKey!=null)f.agentCommand=value;
                    }
                }
                if(f.reviewKey==null)f.hint="无法核对完整命令，请在 Cursor Agents 中审批。";
            }
        }
        return f;
    }
    static string CommandHash(string text) {
        using(var hash=SHA256.Create()) {
            var bytes=Encoding.UTF8.GetBytes(text.Replace("\r\n","\n"));
            return BitConverter.ToString(hash.ComputeHash(bytes)).Replace("-","").ToLowerInvariant();
        }
    }
    // The React shell card renders "$ " plus the command in one Text node.
    // UIA splits that node into syntax spans, including a zero-height newline.
    // Never trim or guess separators, or accept an individual matching span.
    static string ShellText(E code) {
        if(code.Cached.IsOffscreen||code.Cached.IsPassword||code.Cached.ControlType!=ControlType.Text)return null;
        var raw=code.Cached.Name??"";
        var children=code.CachedChildren;
        if(children!=null&&children.Count>0) {
            var text=new StringBuilder();
            foreach(E part in children) {
                if(part.Cached.IsPassword||part.Cached.ControlType!=ControlType.Text||
                   (part.CachedChildren!=null&&part.CachedChildren.Count>0))return null;
                var token=part.Cached.Name??"";
                if(part.Cached.IsOffscreen&&token!="\n"&&token!="\r\n")return null;
                text.Append(token);
            }
            if(raw.Length!=0&&raw!=text.ToString())return null;
            raw=text.ToString();
        }
        return raw.StartsWith("$ ",StringComparison.Ordinal)?raw.Substring(2):null;
    }
    static bool UnsafeReviewNode(E x) {
        return Has(x,"composer-human-message")||Has(x,"anysphere-markdown-container-root")||
            Has(x,"allowlist-toggle")&&Selected(x);
    }
    // Only the two native per-command controls in the same visible review.
    // Never infer a decision from generic Run/OK buttons, menu items, or focus.
    static void TerminalReview(Frame f, E bar, string commandHash, E agentPanel=null) {
        if(bar==null || !f.available || f.minimized || string.IsNullOrEmpty(f.tabId) ||
            f.question!="" || f.formState!="" || string.IsNullOrEmpty(commandHash))return;
        var scope=Shown(bar).ToList();
        const string shellRun="ui-shell-tool-call__run-btn",shellSkip="ui-shell-tool-call__skip-btn";
        var run=Only(scope.Where(x=>Has(x,"composer-run-button")||Has(x,shellRun)));
        var skip=Only(scope.Where(x=>Has(x,"composer-skip-button")||Has(x,shellSkip)));
        if(run==null||skip==null||run==skip||!run.Cached.IsEnabled||!skip.Cached.IsEnabled||
           run.Cached.ControlType!=ControlType.Button||skip.Cached.ControlType!=ControlType.Button)return;
        if(!Regex.IsMatch(Name(run),@"^(Run|Run once|Allow once|运行|仅运行一次|允许一次|仅允许一次)(?:\s*(?:\(?(?:Ctrl\+)?(?:Enter|Return|↵)\)?))?$",RegexOptions.IgnoreCase)||
           !Regex.IsMatch(Name(skip),@"^(Skip|Deny|Reject|跳过|拒绝)(?:\s*\(?(?:Esc|Escape)\)?)?$",RegexOptions.IgnoreCase))return;
        if(Has(run,shellRun)||Has(skip,shellSkip)) {
            if(!Has(run,shellRun)||!Has(skip,shellSkip)||!Has(run,"ui-button")||!Has(skip,"ui-button"))return;
            if(agentPanel!=null) {
                if(!agentPanel.CachedChildren.Cast<E>().Contains(run)||!agentPanel.CachedChildren.Cast<E>().Contains(skip)||
                   Walk(bar).Any(x=>Has(x,"allowlist-toggle")&&Selected(x)))return;
                f.reviewKey=Hash(f.stamp,commandHash,Id(agentPanel),Id(run),Id(skip),Name(run),Name(skip));
                f.allowOnce=run; f.skipOnce=skip;
                return;
            }
            var active=Only(scope.Where(x=>Has(x,"run-command-review-active")));
            var row=Only(Shown(active).Where(x=>Has(x,"virtualized-composer-messages-row")&&
                Shown(x).Contains(run)&&Shown(x).Contains(skip)));
            if(row==null||Walk(row).Any(UnsafeReviewNode))return;
            // Other messages, descriptive text and the allowlist menu must
            // never provide a command for these buttons.
            var panel=Only(Shown(row).Where(x=>x.Cached.ControlType==ControlType.Group&&x.CachedChildren!=null&&
                x.CachedChildren.Cast<E>().Contains(run)&&x.CachedChildren.Cast<E>().Contains(skip)));
            if(panel==null)return;
            var command=Only(panel.CachedChildren.Cast<E>().Where(x=>ShellText(x)!=null&&CommandHash(ShellText(x))==commandHash));
            if(command==null)return;
            f.reviewKey=Hash(f.stamp,commandHash,Id(active),Id(row),Id(panel),Id(command),Id(run),Id(skip),Name(run),Name(skip));
            f.allowOnce=run;
            f.skipOnce=skip;
            return;
        }
        var card=scope.LastOrDefault(x=>(Has(x,"virtualized-composer-messages-row")||Has(x,"tool-call-wrapper")||
            Has(x,"tool-call-layout")||Has(x,"run-command-review-active"))&&
            Shown(x).Contains(run)&&Shown(x).Contains(skip));
        if(card==null)return;
        var nodes=Shown(card).ToList();
        if(nodes.Any(UnsafeReviewNode))return;
        // No partial, truncated, whitespace-insensitive, or case-insensitive matches.
        var code=nodes.FirstOrDefault(x=>{
            if(x==run||x==skip||x.Cached.ControlType==ControlType.Button)return false;
            if(x.Cached.ControlType==ControlType.Text)return CommandHash(x.Cached.Name??"")==commandHash;
            var parts=Shown(x).Where(n=>n.Cached.ControlType==ControlType.Text).Select(n=>n.Cached.Name??"").ToArray();
            return parts.Length>1 && (CommandHash(string.Concat(parts))==commandHash ||
                CommandHash(string.Join("\n",parts))==commandHash);
        });
        if(code==null)return;
        f.reviewKey=Hash(f.stamp,commandHash,Id(card),Id(code),Id(run),Id(skip),Name(run),Name(skip));
        f.allowOnce=run;
        f.skipOnce=skip;
    }
    static Frame Inspect(Host host, string commandHash=null) {
        var f=new Frame();
        if(IsIconic(host.handle)){
            f.minimized=true; f.stamp=Hash(host.target,"minimized");return f;
        }
        var root=Snapshot(host);
        var all=Shown(root).ToList();
        if(host.agentWindow&&!all.Any(x=>Has(x,"composer-bar")))return InspectAgents(host,all);
        f.usageLabel=UsageLabel(all);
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
        if(f.tabId!="")IdeQueue(f,bar);
        f.editor=Only(scope.Where(x=>x.Cached.ControlType==ControlType.Edit&&Has(x,"aislash-editor-input")));
        var forms=scope.Where(x=>Has(x,Form)).ToArray();
        if(forms.Length==1)Questionnaire(f,forms[0]);
        else if(forms.Length>1||scope.Any(x=>Has(x,"has-pending-questionnaire"))) {
            f.formState="editor forms="+forms.Length;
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
        if(human>=0){
            var message=Walk(visibleRows[human]).First(x=>Has(x,"composer-human-message"));
            f.prompt=ReadPrompt(message);
            f.messageKey=Hash(host.target,Id(message));
        }
        var blocks=new List<string>();
        foreach(var row in visibleRows.Skip(human+1)) {
            var parts=Walk(row).ToList();
            if(f.busy && human>=0 && parts.Any(ThinkingStatus))f.thinking=true;
            if(parts.Any(x=>Regex.IsMatch(x.Cached.ClassName??"","thinking|reasoning|questionnaire|tool-call|work-group|activity-group")))continue;
            foreach(var part in parts.Where(x=>Has(x,"agent-transcript-row-markdown")||Has(x,"anysphere-markdown-container-root")||Has(x,"ui-markdown__paragraph"))){
                var text=Read(part);
                if(text.Length>0&&!blocks.Any(t=>t.Contains(text)))blocks.Add(text);
            }
        }
        f.text=string.Join("\n\n",blocks);
        f.context=Hash(host.target,Id(bar),Id(label),f.tab,f.busy,Id(Only(forms)),f.question,f.choices,
            f.selected,f.submit,Id(f.editor),Id(f.halt),tabs.Select(x=>Id(x)).ToArray(),
            f.formKey,f.answers,f.freeformGroups,f.freeform,Id(f.ok));
        f.stamp=Hash(f.context,f.tabId,f.prompt,f.messageKey);
        if(commandHash!=null)TerminalReview(f,bar,commandHash);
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
        WaitForDraft(field,text,320);
    }
    // Allow a delayed/ignored SetValue the full fallback window. An exact
    // readback must survive another UI cycle before the final Inspect checks.
    static void WaitForDraft(E editor,string text,int budget) {
        var expected=Draft(text);
        bool matched=false;
        for(int remaining=budget;remaining>0;) {
            var pause=Math.Min(remaining,remaining==budget?35:matched?50:80);
            Thread.Sleep(pause);
            remaining-=pause;
            bool exact=Draft(Value(editor))==expected;
            if(exact && matched)return;
            matched=exact;
        }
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
        WaitForDraft(editor,text,interactive?240:800);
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
    static void Fill(Host h,Frame before,string text,int slot,string stoppedPrompt=null) {
        bool reply=slot>=0;
        var field=reply?before.fields[slot]:before.editor;
        Require(field!=null && field.Current.IsEnabled && !field.Current.IsOffscreen &&
            !field.Current.IsPassword && !string.IsNullOrWhiteSpace(text) && text.Length<=16000,"输入框不可用或内容为空。");
        var existing=Draft(Value(field));
        if(existing==Draft(text)) return;
        Require(CanFill(existing,stoppedPrompt),"电脑上有未发送的草稿，操作已取消。");
        Func<E> checkEditor=delegate {
            var ready=Inspect(h);
            Require(ready.available && (reply?SameReplyTarget(before,ready,slot):SameDraftContext(before,ready,stoppedPrompt)),"Cursor 会话已变化，未发送。");
            var editor=reply?ready.fields[slot]:ready.editor;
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
    // The Agents composer can still expose the voice/disabled button after
    // the text provider has already accepted the draft. Retry reads only.
    static Frame SubmitDraft(Host h,Frame before,Request r) {
        var clock=Stopwatch.StartNew();
        Fill(h,before,r.text,-1,r.stoppedPrompt);
        long filled=clock.ElapsedMilliseconds;
        int checks=0;
        Frame ready;
        for(;;) {
            ready=Inspect(h);
            checks++;
            Require(ready.available && ready.editor!=null && Automation.Compare(before.editor,ready.editor) &&
                Valid(h.handle,h.pid) && !IsIconic(h.handle) && before.tabId==ready.tabId,
                "Cursor 输入窗口已变化，未点击发送。");
            var draft=Draft(Value(ready.editor));
            if(h.agentWindow && draft=="" && ready.messageKey!="" && ready.messageKey!=before.messageKey) {
                // The editor consumed the draft on its own. The caller must
                // verify a fresh message on this tab. Never click again.
                break;
            }
            Require(ready.queueCount==0,"Cursor 队列已变化，未点击发送。");
            Require(!ready.busy && ready.question=="" && SameDraftContext(before,ready,r.stoppedPrompt) &&
                draft==Draft(r.text),"Cursor 对话或草稿已变化，未发送。");
            var button=ready.run;
            bool enabled=false;
            try {
                enabled=button!=null && button.Cached.IsEnabled && button.Current.IsEnabled && !button.Current.IsOffscreen &&
                    button.Current.Name==button.Cached.Name && button.Current.ClassName==button.Cached.ClassName;
            } catch(ElementNotAvailableException) {
                // The composer replaced its voice/send control between UIA reads.
            }
            if(enabled) {
                long readyAt=clock.ElapsedMilliseconds;
                r.submitAttempted=true;
                Invoke(button);
                long clicked=clock.ElapsedMilliseconds;
                Thread.Sleep(50);
                Frame after;
                try { after=Inspect(h); }
                catch(ElementNotAvailableException) {
                    // The click already happened. A pre-click frame is never a
                    // receipt; let the caller look for the new turn normally.
                    after=ready;
                }
                after.sendTiming=new {fillMs=filled,buttonMs=readyAt-filled,checks,invokeMs=clicked-readyAt,
                    readMs=clock.ElapsedMilliseconds-clicked};
                return after;
            }
            if(clock.ElapsedMilliseconds-filled>=2500 || checks>=14) {
                Require(h.agentWindow,"找不到 Cursor 发送按钮，已保留草稿。");
                ready.pendingDraft=true;
                break;
            }
            Thread.Sleep(Math.Min(250,checks*50));
        }
        ready.sendTiming=new {fillMs=filled,buttonMs=clock.ElapsedMilliseconds-filled,checks};
        return ready;
    }
    // Agents replaces the single active tab when a different sidebar chat is
    // opened. Only the labelled chat trigger is navigable. Its neighbours
    // include "new chat", pin and archive buttons.
    class AgentChat {
        public string key,title,project;
        [ScriptIgnore] public E trigger;
    }
    static E ProjectHeader(E section) {
        var head=Only(Walk(section).Where(x=>Has(x,"ui-sidebar-section-head")));
        return Only(Walk(head).Where(x=>Has(x,"ui-sidebar-menu-button-trigger")&&x.Cached.ControlType==ControlType.Button));
    }
    static IEnumerable<AgentChat> ProjectChats(E section,string prefix,string project,string filter=null) {
        foreach(var item in Walk(section).Where(x=>Has(x,"ui-sidebar-menu-item")&&x.Cached.ControlType==ControlType.ListItem)) {
            var trigger=Only(Walk(item).Where(x=>x.Cached.ControlType==ControlType.Button&&Has(x,"ui-sidebar-menu-button-trigger")));
            var title=Name(trigger);
            if(title.Length==0 || title.Length>512 || (filter!=null&&title!=filter) || !trigger.Cached.IsEnabled)continue;
            var label=Only(Walk(trigger).Where(x=>Has(x,"ui-sidebar-menu-button-label")));
            if(label==null || Read(label)!=title)continue;
            yield return new AgentChat{key=prefix+Hash(prefix,title),title=title,project=project,trigger=trigger};
        }
    }
    // A tab title is only a filter. Require a single selected native
    // sidebar trigger, scoped to the same project used by OpenAgentChat.
    // Never expand hidden sections or focus controls during polling.
    static string ActiveChatKey(Host host,E sidebar,string title) {
        if(sidebar==null||title.Length==0)return null;
        string match=null;
        try {
            foreach(var section in Walk(sidebar).Where(x=>Has(x,"ui-sidebar-section"))) {
                var head=ProjectHeader(section);
                if(head==null||Name(head)=="")continue;
                var hits=ProjectChats(section,"",Name(head),title).Take(2).ToArray();
                if(hits.Length!=1||!Selected(hits[0].trigger))continue;
                if(match!=null)return null;
                string prefix=ProjectPrefix(host,head);
                match=prefix+Hash(prefix,title);
            }
        } catch(ElementNotAvailableException) { return null; }
          catch(InvalidOperationException) { return null; }
        return match;
    }
    static string ProjectPrefix(Host host,E head) {
        return "agent:"+Hash(host.target,Id(head),Name(head))+":";
    }
    // The UIA nodes of a collapsed project's children are destroyed. Read
    // them only on explicit list requests, and restore the original state.
    static ExpandCollapsePattern ExpandProject(Host host,E head) {
        var pattern=Pattern<ExpandCollapsePattern>(head,ExpandCollapsePattern.Pattern);
        if(pattern==null || pattern.Current.ExpandCollapseState!=ExpandCollapseState.Collapsed)return null;
        Require(Valid(host.handle,host.pid)&&!IsIconic(host.handle)&&head.Current.Name==head.Cached.Name,
            "项目列表已变化，请重新打开会话列表。");
        pattern.Expand();
        return pattern;
    }
    static void RestoreCollapsed(ExpandCollapsePattern pattern) {
        if(pattern==null)return;
        try {
            // Expand is asynchronous in Chromium. A slow render can still be
            // pending when the read budget expires.
            for(int i=0;i<8&&pattern.Current.ExpandCollapseState==ExpandCollapseState.Collapsed;i++)
                Thread.Sleep(25);
            if(pattern.Current.ExpandCollapseState==ExpandCollapseState.Expanded)pattern.Collapse();
        } catch(ElementNotAvailableException) { /* Project removed. */ }
          catch(InvalidOperationException) { /* Continue restoring the rest. */ }
    }
    static E ReloadProject(E section,E head) {
        var current=CachedTree(section);
        var header=ProjectHeader(current);
        Require(header!=null&&Id(header)==Id(head)&&Name(header)==Name(head),"项目已变化，请重新打开会话列表。");
        return current;
    }
    static ExpandCollapsePattern SidebarToggle(Host host,bool show) {
        string label=show?@"^(Show Sidebar|显示侧栏|显示侧边栏|展开侧边栏)$":@"^(Hide Sidebar|隐藏侧栏|隐藏侧边栏|收起侧边栏)$";
        var button=Only(Shown(Snapshot(host)).Where(x=>Has(x,"ui-icon-button")&&x.Cached.ControlType==ControlType.Button&&
            x.Cached.IsEnabled&&Regex.IsMatch(Name(x),label,RegexOptions.IgnoreCase)));
        if(button==null||button.Current.Name!=button.Cached.Name||button.Current.IsOffscreen)return null;
        return Pattern<ExpandCollapsePattern>(button,ExpandCollapsePattern.Pattern);
    }
    static bool CanBrowse(Frame f) {
        return f.available&&!f.minimized&&!f.busy&&f.question==""&&f.formState==""&&string.IsNullOrEmpty(f.reviewKey);
    }
    static Frame WithSidebar(Host host,Frame before,Func<Frame,Frame> action) {
        if(before.sidebarRoot!=null||!CanBrowse(before))
            return action(before);
        var show=SidebarToggle(host,true);
        if(show==null||show.Current.ExpandCollapseState!=ExpandCollapseState.Collapsed)return action(before);
        try {
            show.Expand();
            for(int n=0;n<10;n++) {
                Thread.Sleep(70);
                var current=Inspect(host);
                Require(current.stamp==before.stamp,"Cursor 会话已变化，请刷新后重试。");
                if(current.sidebarRoot!=null&&Walk(current.sidebarRoot).Any(x=>Has(x,"ui-sidebar-section")))return action(current);
            }
            return action(before);
        } finally {
            if(Valid(host.handle,host.pid)&&!IsIconic(host.handle)) {
                var hide=SidebarToggle(host,false);
                if(hide!=null&&hide.Current.ExpandCollapseState==ExpandCollapseState.Expanded)hide.Collapse();
            }
        }
    }
    static object[] UniqueChats(AgentChat[][] pages) {
        // Keep sidebar order even if some sections take longer to render.
        // Don't guess between same-title siblings. Do not serialize UIA nodes.
        return pages.Where(p=>p!=null).SelectMany(p=>p).GroupBy(row=>row.key)
            .Where(g=>g.Count()==1).Select(g=>(object)g.First()).ToArray();
    }
    static object[] AgentSessions(Host host,Frame f,bool preview=false) {
        var clock=Stopwatch.StartNew();
        var sections=Walk(f.sidebarRoot).Where(x=>Has(x,"ui-sidebar-section")).ToArray();
        var pages=new AgentChat[sections.Length][];
        // Share the render wait across a small batch. UIA calls remain on the
        // worker thread. Restore only projects expanded by this request.
        const int batch=6;
        for(int start=0;start<sections.Length;start+=batch) {
            var opened=new ExpandCollapsePattern[Math.Min(batch,sections.Length-start)];
            var pending=new bool[opened.Length];
            try {
                for(int i=0;i<opened.Length;i++) {
                    var section=sections[start+i];
                    var head=ProjectHeader(section);
                    if(Name(head)=="")continue;
                    try {
                        if(CanBrowse(f)&&clock.ElapsedMilliseconds<4500)opened[i]=ExpandProject(host,head);
                        else f.sidebarIncomplete=true;
                        if(opened[i]!=null)pending[i]=true;
                        else pages[start+i]=ProjectChats(section,ProjectPrefix(host,head),Name(head)).ToArray();
                    } catch(ElementNotAvailableException) { f.sidebarIncomplete=true; }
                      catch(InvalidOperationException) { f.sidebarIncomplete=true; }
                }
                var wait=Stopwatch.StartNew();
                while(pending.Any(x=>x)) {
                    Thread.Sleep(wait.ElapsedMilliseconds<60?35:45);
                    for(int i=0;i<opened.Length;i++) {
                        if(!pending[i])continue;
                        var section=sections[start+i];
                        var head=ProjectHeader(section);
                        try {
                            var node=ReloadProject(section,head);
                            bool ready=opened[i].Current.ExpandCollapseState==ExpandCollapseState.Expanded &&
                                Walk(node).Any(x=>Has(x,"ui-sidebar-section-content-clip")&&Walk(x).Any(y=>Has(y,"ui-sidebar-menu-item")));
                            if(!ready && wait.ElapsedMilliseconds<1050 && clock.ElapsedMilliseconds<5300)continue;
                            if(!ready)f.sidebarIncomplete=true;
                            pages[start+i]=ProjectChats(node,ProjectPrefix(host,head),Name(head)).ToArray();
                        } catch(ElementNotAvailableException) { f.sidebarIncomplete=true; }
                          catch(InvalidOperationException) { f.sidebarIncomplete=true; }
                        pending[i]=false;
                    }
                }
            } finally {
                for(int i=opened.Length-1;i>=0;i--)RestoreCollapsed(opened[i]);
            }
            if(preview && start==0 && sections.Length>batch) {
                var first=UniqueChats(pages).Take(128).ToArray();
                if(first.Length>1)Console.WriteLine(Json.Serialize(new{preview=new{tabs=f.tabs,sidebar=first}}));
            }
        }
        // Keep each pipe frame under the serializer limit even for large projects.
        var rows=UniqueChats(pages);
        const int pageSize=128;
        for(int i=0;i<rows.Length-pageSize;i+=pageSize)
            Console.WriteLine(Json.Serialize(new{sidebarPage=rows.Skip(i).Take(pageSize)}));
        return rows.Skip(rows.Length==0?0:((rows.Length-1)/pageSize)*pageSize).ToArray();
    }
    static Frame OpenAgentChat(Host h,Frame before,string key) {
        const string changed="会话列表已变化，请重新打开会话列表。";
        Require(CanBrowse(before),changed);
        if(before.activeChatKey==key)return before;
        var section=Only(Walk(before.sidebarRoot).Where(x=>Has(x,"ui-sidebar-section")&&
            key.StartsWith(ProjectPrefix(h,ProjectHeader(x)),StringComparison.Ordinal)));
        var head=ProjectHeader(section);
        Require(head!=null,changed);
        string prefix=ProjectPrefix(h,head);
        var expanded=ExpandProject(h,head);
        try {
            bool scrolled=false;
            var wait=Stopwatch.StartNew();
            var node=section;
            // While the project is animating, poll its subtree, not the entire
            // conversation. Recheck the live window before acting on a new tree.
            for(int i=0;wait.ElapsedMilliseconds<1500;i++){
                if(expanded!=null||i>0) {
                    Thread.Sleep(i<4?20:55);
                    node=ReloadProject(section,head);
                }
                var candidates=ProjectChats(node,prefix,Name(head)).Where(x=>x.key==key).Take(2).ToArray();
                Require(candidates.Length<2,changed);
                if(candidates.Length==0)continue;
                var chat=candidates[0];
                var trigger=chat.trigger;
                if(trigger.Current.IsOffscreen){
                    if(!scrolled){
                        var scroll=Pattern<ScrollItemPattern>(trigger,ScrollItemPattern.Pattern);
                        if(scroll!=null)scroll.ScrollIntoView();
                        scrolled=true;
                    }
                    continue;
                }
                if(node!=section){
                    var current=Inspect(h);
                    Require(CanBrowse(current)&&current.stamp==before.stamp,changed);
                    var project=Only(Walk(current.sidebarRoot).Where(x=>Has(x,"ui-sidebar-section")&&
                        ProjectPrefix(h,ProjectHeader(x))==prefix));
                    var fresh=ProjectChats(project,prefix,Name(head)).Where(x=>x.key==key).Take(2).ToArray();
                    Require(fresh.Length==1&&Id(fresh[0].trigger)==Id(trigger),changed);
                    trigger=fresh[0].trigger;
                }
                Require(!trigger.Current.IsOffscreen&&trigger.Current.IsEnabled&&trigger.Current.Name==trigger.Cached.Name&&
                    trigger.Current.ClassName==trigger.Cached.ClassName&&Valid(h.handle,h.pid)&&!IsIconic(h.handle),changed);
                var toggle=Pattern<TogglePattern>(trigger,TogglePattern.Pattern);
                Require(toggle!=null,"此版本的 Cursor Agents 未提供可识别的会话切换控件。");
                toggle.Toggle();
                // Never toggle twice, even if the workbench is slow to load.
                for(int j=0;j<24;j++){
                    Thread.Sleep(j<2?30:100);
                    var after=Inspect(h);
                    if(after.available&&after.tab==chat.title&&after.stamp!=before.stamp&&after.tabId!=before.tabId&&
                        (before.messageKey==""||after.messageKey!=before.messageKey)&&
                        (after.activeChatKey==key||(after.activeChatKey==null&&before.tab!=chat.title)))return after;
                }
                throw new Fault("未能确认 Cursor Agents 已切换到所选会话，请刷新会话列表。");
            }
            throw new Fault(changed);
        } finally {
            RestoreCollapsed(expanded);
        }
    }

    // Only an explicit request for queue details may expand the native list.
    // Never invoke any queue action, even when expansion is unavailable.
    static Frame QueueDetails(Host h,Frame before,int count) {
        const string stale="Cursor 队列已变化，请重新查看。";
        Require(before.tabId!=""&&before.available&&before.queueCount==count&&count>0,stale);
        var button=before.queueButton;
        if(before.queueLabels.Length!=0 || button==null || before.question!="" ||
            before.formState!="" || !string.IsNullOrEmpty(before.reviewKey))return before;
        var pattern=Pattern<ExpandCollapsePattern>(button,ExpandCollapsePattern.Pattern);
        if(pattern==null || pattern.Current.ExpandCollapseState!=ExpandCollapseState.Collapsed)return before;
        Require(Valid(h.handle,h.pid)&&!IsIconic(h.handle)&&!button.Current.IsOffscreen&&
            button.Current.IsEnabled&&button.Current.Name==button.Cached.Name,stale);
        try {
            pattern.Expand();
            for(int i=0;i<6;i++) {
                Thread.Sleep(60);
                var next=Inspect(h);
                Require(next.available&&next.tabId==before.tabId&&next.stamp==before.stamp&&next.queueCount==count,stale);
                if(next.queueLabels.Length>0)return next;
            }
            return before;
        } finally {
            RestoreCollapsed(pattern);
        }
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
        var f=Inspect(h,r.op=="review"&&r.review!=null?r.review.commandHash:null);
        if(r.op=="sessions"){
            if(h.agentWindow)return WithSidebar(h,f,frame=>{frame.sidebar=AgentSessions(h,frame,r.preview);return frame;});
            return f;
        }
        if(r.op=="read"){f.keyboardAvailable=KeyboardAvailable();return f;}
        Require(f.stamp==r.expected,"窗口、会话或选项已变化，请重新核对。");
        if(r.op=="queue")return QueueDetails(h,f,r.index);
        if(r.op=="switch"&&h.agentWindow&&r.text!=null&&r.text.StartsWith("agent:",StringComparison.Ordinal))
            return WithSidebar(h,f,frame=>OpenAgentChat(h,frame,r.text));
        if(r.op=="review"){
            Require(r.review!=null && !string.IsNullOrEmpty(f.reviewKey),"没有与命令完全匹配的审批。");
            if(r.review.action=="inspect")return new {reviewKey=f.reviewKey,agentCommand=f.agentCommand};
            Require(f.reviewKey==r.review.key && (r.review.action=="allowOnce"||r.review.action=="deny") &&
                Valid(h.handle,h.pid)&&!IsIconic(h.handle),"审批已变化。");
            var button=r.review.action=="allowOnce"?f.allowOnce:f.skipOnce;
            Require(button.Current.Name==button.Cached.Name&&button.Current.ClassName==button.Cached.ClassName,"审批按钮已变化。");
            Invoke(button);
            return new {reviewKey=f.reviewKey};
        }
        if(r.op=="restore"&&f.minimized){
            var w=Pattern<WindowPattern>(E.FromHandle(h.handle),WindowPattern.Pattern);
            Require(w!=null,"无法恢复 Cursor 窗口。");
            w.SetWindowVisualState(WindowVisualState.Normal);
        }else if(r.op=="choose"&&r.index>=0&&r.index<f.options.Length) {
            var option=f.options[r.index];
            if(option.Current.IsOffscreen){
                var scroll=Pattern<ScrollItemPattern>(option,ScrollItemPattern.Pattern);
                Require(scroll!=null,"该选项不在可见区域，Cursor 暂不支持滚动到此项。");
                scroll.ScrollIntoView();
                Thread.Sleep(120);
                var visible=Inspect(h);
                Require(visible.stamp==r.expected && r.index<visible.options.Length &&
                    Automation.Compare(option,visible.options[r.index]),"滚动后问卷已变化，请重新核对。");
                option=visible.options[r.index];
            }
            Require(option.Current.IsEnabled&&!option.Current.IsOffscreen,"该选项当前不可用。");
            var select=Pattern<SelectionItemPattern>(option,SelectionItemPattern.Pattern);
            var toggle=Pattern<TogglePattern>(option,TogglePattern.Pattern);
            if(Pattern<InvokePattern>(option,InvokePattern.Pattern)!=null)Invoke(option);
            else if(select!=null)select.Select();
            else if(toggle!=null)toggle.Toggle();
            else throw new Fault("Cursor 未提供该选项的操作接口。");
        }else if(r.op=="reply" && f.question.Length>0 && r.index>0 && r.index<=f.fields.Length &&
            (f.freeformGroups==null?f.freeform&&r.index==1:f.freeformGroups.Contains(r.index))) {
            int slot=r.index-1;
            var field=f.fields[slot];
            if(field.Current.IsOffscreen){
                var scroll=Pattern<ScrollItemPattern>(field,ScrollItemPattern.Pattern);
                Require(scroll!=null,"无法滚动到该题的输入框。");
                scroll.ScrollIntoView();
                Thread.Sleep(120);
                var visible=Inspect(h);
                Require(visible.stamp==r.expected&&SameReplyTarget(f,visible,slot),"滚动后提问已变化，未填写。");
                f=visible;
            }
            Fill(h,f,r.text,slot);
            for(int i=0;i<5;i++){
                Thread.Sleep(140);
                var after=Inspect(h);
                Require(SameReplyTarget(f,after,slot),"问卷已变化，请核对答案。");
                if(after.customAnswered.Contains(r.index)&&Draft(Value(after.fields[slot]))==Draft(r.text))return after;
            }
            throw new Fault("Cursor 尚未确认这一题的自填答案，请核对后再提交。");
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
            Require(f.queueCount==0,"Cursor 队列还有待处理的消息，请加入排队。");
            return SubmitDraft(h,f,r);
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
