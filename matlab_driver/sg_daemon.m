function sg_daemon(port,mode)
assert(ismember(mode,{'mock','real'}));
realMode=strcmp(mode,'real');
token=getenv('SG_SESSION');
assert(~isempty(token),'Missing session');
server=java.net.ServerSocket(port,1,java.net.InetAddress.getByName('127.0.0.1'));
closeServer=onCleanup(@()server.close());
server.setSoTimeout(90000);
socket=server.accept();
closeSocket=onCleanup(@()socket.close());
socket.setTcpNoDelay(true);
input=java.io.BufferedReader(java.io.InputStreamReader(socket.getInputStream(),'UTF-8'));
output=java.io.PrintWriter(java.io.OutputStreamWriter(socket.getOutputStream(),'UTF-8'),true);
tg=[]; model=[]; loaded=false; selected={}; rpmPath=''; tailPath=''; active=false;
driverDir=fileparts(mfilename('fullpath'));
addpath(driverDir,'-begin');
cache=tempname(tempdir); mkdir(cache);
previous=pwd; cleanup=onCleanup(@()cd(previous)); cd(cache);
if realMode
    tg=slrt('TargetPC1');
else
    sg_mock_target('reset');
end
last=tic; beat=tic; started=tic; managed=[];
while true
    if input.ready()
        line=input.readLine();
        if isempty(line),break,end
        r=struct('ok',true,'id',0);
        try
            q=jsondecode(char(line));
            assert(isfield(q,'token')&&strcmp(token,q.token),'Wrong session');
            r.id=q.id;
            switch q.cmd
                case 'ping'
                    r.mode=mode;
                case 'status'
                    r.status=statusNow();
                    r.loaded=loaded;
                case 'inspect_model'
                    assertIdle();
                    model=sg_parse_model_meta(q.path);
                    loaded=false; selected={}; rpmPath=''; tailPath='';
                    r.model=model;
                case 'build_model'
                    assertIdle();
                    if realMode
                        source=model.folder;
                        addpath(source);
                        Simulink.fileGenControl('set','CacheFolder',cache,'CodeGenFolder',cache,'createDir',true);
                        if exist(fullfile(source,'init.m'),'file')
                            evalin('base',['run(''' strrep(fullfile(source,'init.m'),'''','''''') ''')']);
                        end
                        load_system(fullfile(source,[model.name '.slx']));
                        set_param(model.name,'RTWVerbose','off');
                        params=get_param(model.name,'ObjectParameters');
                        if isfield(params,'xPCisDownloadable'),set_param(model.name,'xPCisDownloadable','off');end
                        slbuild(model.name);
                        m=sg_parse_model_meta(fullfile(cache,[model.name '.slx']));
                        if ~isempty(m.params),model.params=m.params;end
                        if ~isempty(m.signals),model.signals=m.signals;end
                        if ~isempty(m.signals)&&~isempty(m.params)
                            r.generated=fullfile(cache,[model.name '.slx']);
                        end
                    end
                    loaded=false; r.model=model;
                case 'load_app'
                    assertIdle();
                    assert(~isempty(model),'Inspect a model first');
                    loaded=false;
                    if realMode
                        addpath(model.folder);
                        tg=load(tg,model.name);
                        assert(strcmp(tg.Application,model.name),'Application mismatch');
                    else
                        sg_mock_target('load',model.params);
                    end
                    managed=[]; loaded=true; r.loaded=true;
                case 'get_params'
                    assertReady();
                    keys=q.indices;
                    r.values=cell(1,numel(keys));
                    for i=1:numel(keys)
                        v=getValue(model.params(keys(i)));
                        r.values{i}=reshape(double(v),1,[]);
                    end
                case 'set_param'
                    assertReady();
                    p=model.params(q.index);
                    old=getValue(p);
                    v=double(q.value(:));
                    assert(numel(v)==numel(old)&&all(isfinite(v)),'Invalid parameter size/value');
                    desired=reshape(v,size(old));
                    try
                        setValue(p,desired);
                        got=getValue(p);
                        assert(isequal(size(got),size(old)) && all(abs(double(got(:))-v)<=1e-9+abs(v)*1e-7),'Readback mismatch');
                    catch err
                        setValue(p,old);
                        assert(isequaln(old,getValue(p)),'Rollback verification failed');
                        rethrow(err);
                    end
                    r.value=reshape(double(got),1,[]);
                    r.verified=true;
                case 'configure_scopes'
                    assertIdle();assertReady();
                    if isempty(q.signals),selected={};else,selected=cellstr(q.signals);end
                    rpmPath=q.speed; tailPath=q.tail;
                    if realMode
                        if ~isempty(rpmPath)
                            leaf=lower(regexp(rpmPath,'[^/]+$','match','once'));
                            assert(~isempty(regexp(leaf,'(n_meas|speed_meas|rpm_meas|n_fb|speed_fb|speed_rpm)','once')) && isempty(regexp(leaf,'(ref|target|cmd|err|duty|abort|state|fault|enable|flag|reset)','once')), ...
                                'Speed safety signal must be a measured mechanical rpm channel');
                            assert(isscalar(getsignal(tg,rpmPath)),'Speed must be scalar');
                        end
                        if ~isempty(tailPath),assert(isscalar(getsignal(tg,tailPath)),'Tail must be scalar');end
                        for j=1:numel(selected),getsignal(tg,selected{j});end
                        managed=sg_configure(tg,model,selected,managed);
                    end
                    r.count=numel(selected);
                case 'start_run'
                    assertIdle();assertReady();
                    if realMode
                        for sid=managed,start(getscope(tg,sid));end
                        start(tg);
                    else
                        sg_mock_target('start');
                    end
                    started=tic;active=true;r.status='running';
                case 'stop_run'
                    assertReady();
                    if strcmpi(statusNow(),'running')
                        [rpm,tail]=measure();
                        forced=isfield(q,'confirmed')&&islogical(q.confirmed)&&isscalar(q.confirmed)&&q.confirmed;
                        safe=(isscalar(rpm)&&isfinite(rpm)&&abs(rpm)<=100)||(isempty(rpmPath)&&isempty(rpm)&&tail);
                        assert(forced||safe,'STOP_LOCKED: CPLD active short circuit risk');
                        if realMode
                            stop(tg);
                        else
                            sg_mock_target('stop');
                        end
                    end
                    r.status=statusNow();
                    assert(strcmpi(r.status,'stopped'),'Stop not confirmed');
                    active=false;
                case 'export_run'
                    assertIdle();assertReady();
                    if realMode
                        for sid=managed
                            sc=getscope(tg,sid);
                            if strcmpi(sc.Status,'Acquiring'),stop(sc);end
                        end
                        r.files=sg_scope_export(tg,model,q.dir);
                    else
                        if ~exist(q.dir,'dir'),mkdir(q.dir);end
                        speed=500;
                        save(fullfile(q.dir,'mock_scope.mat'),'speed','-v7');
                        r.files={'mock_scope.mat'};
                    end
                case 'shutdown'
                    assertIdle(); emit(r); return
                otherwise
                    error('Unsupported command')
            end
        catch err
            r.ok=false;r.error=err.message;
        end
        emit(r);
    end
    if active && toc(last)>=0.025
        last=tic;
        try
            st=statusNow();
            if strcmpi(st,'stopped')
                active=false;
                emit(struct('event','stopped','t',toc(started)));
            else
                [speed,tail]=measure();
                values=cell(1,numel(selected));
                for k=1:numel(selected)
                    if realMode,values{k}=getsignal(tg,selected{k});else,values{k}=speed;end
                end
                emit(struct('event','sample','rpm',speed,'tail',tail,'t',toc(started),'values',{values}));
            end
        catch err
            emit(struct('event','fault','error',err.message));
        end
    end
    if toc(beat)>1
        beat=tic;emit(struct('event','alive'));
        if output.checkError(),break,end
    end
    pause(0.002);
end
    function emit(msg)
        msg.qpc_s=double(java.lang.System.nanoTime())/1e9;
        output.println(jsonencode(msg));
    end
    function s=statusNow()
        if realMode,s=tg.Status;else,s=sg_mock_target('status');end
    end
    function assertIdle()
        assert(~active&&strcmpi(statusNow(),'stopped'),'Target is not stopped');
    end
    function assertReady()
        assert(loaded,'Load application first');
        if realMode,assert(strcmp(tg.Application,model.name),'Application changed');end
    end
    function [n,tail]=measure()
        n=[];tail=false;
        if ~realMode
            [~,n]=sg_mock_target('sample');
            return
        end
        try
            if ~isempty(rpmPath)
                n=double(getsignal(tg,rpmPath));
            elseif ~isempty(tailPath)
                tail=isequal(double(getsignal(tg,tailPath)),1);
            end
        catch
            n=[];tail=false;
        end
    end
    function v=getValue(p)
        if realMode
            pid=getparamid(tg,p.blockname,p.paramname);
            assert(isfinite(pid)&&pid>=0,'Missing tunable parameter');
            v=getparam(tg,pid);
        else
            v=sg_mock_target('get',[p.blockname '#' p.paramname]);
        end
    end
    function setValue(p,v)
        if realMode
            pid=getparamid(tg,p.blockname,p.paramname);
            assert(isfinite(pid)&&pid>=0,'Missing tunable parameter');
            setparam(tg,pid,v);
        else
            sg_mock_target('set',[p.blockname '#' p.paramname],v);
        end
    end
end
