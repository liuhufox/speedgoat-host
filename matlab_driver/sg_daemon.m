function sg_daemon(port)
%SG_DAEMON Speedgoat TargetPC1 实时后台无弹窗守护进程（纯真机模式）
token = getenv('SG_SESSION');
assert(~isempty(token), 'Missing session');
server = java.net.ServerSocket(port, 1, java.net.InetAddress.getByName('127.0.0.1'));
closeServer = onCleanup(@()server.close());
server.setSoTimeout(90000);
socket = server.accept();
closeSocket = onCleanup(@()socket.close());
socket.setTcpNoDelay(true);
input = java.io.BufferedReader(java.io.InputStreamReader(socket.getInputStream(), 'UTF-8'));
output = java.io.PrintWriter(java.io.OutputStreamWriter(socket.getOutputStream(), 'UTF-8'), true);

model = []; loaded = false; selected = {}; rpmPath = ''; tailPath = ''; active = false;
driverDir = fileparts(mfilename('fullpath'));
addpath(driverDir, '-begin');
cache = tempname(tempdir); mkdir(cache);
previous = pwd; cleanup = onCleanup(@()cd(previous)); cd(cache);

tg = slrt('TargetPC1');
last = tic; beat = tic; started = tic; managed = [];

while true
    if input.ready()
        line = input.readLine();
        if isempty(line), break, end
        r = struct('ok', true, 'id', 0);
        try
            q = jsondecode(char(line));
            assert(isfield(q, 'token') && strcmp(token, q.token), 'Wrong session');
            r.id = q.id;
            switch q.cmd
                case 'ping'
                    r.mode = 'real';
                    r.target_app = appNow();
                case 'status'
                    r.status = statusNow();
                    r.loaded = loaded;
                    r.target_app = appNow();
                    r.stop_time = stopTimeNow();
                case 'inspect_model'
                    assertIdle();
                    model = sg_parse_model_meta(q.path);
                    loaded = strcmp(appNow(), model.name);
                    selected = {}; rpmPath = ''; tailPath = '';
                    r.model = model;
                    r.loaded = loaded;
                    r.target_app = appNow();
                case 'build_model'
                    assertIdle();
                    assert(~isempty(model), 'Inspect a model first');
                    source = model.folder;
                    addpath(source);
                    for sub = {'pwm_adc_sync', 'fpga_io397', 'rs485_sfun', 'slrt_build'}
                        subDir = fullfile(source, sub{1});
                        if isfolder(subDir), addpath(subDir); end
                    end
                    Simulink.fileGenControl('set', 'CacheFolder', cache, 'CodeGenFolder', cache, 'createDir', true);
                    if exist(fullfile(source, 'init.m'), 'file')
                        evalin('base', ['run(''' strrep(fullfile(source, 'init.m'), '''', '''''') ''')']);
                    end
                    load_system(fullfile(source, [model.name '.slx']));
                    set_param(model.name, 'RTWVerbose', 'off');
                    params = get_param(model.name, 'ObjectParameters');
                    if isfield(params, 'xPCisDownloadable'), set_param(model.name, 'xPCisDownloadable', 'off'); end
                    slbuild(model.name);
                    % 同步编译产物到 slrt_build（若存在）或模型根目录，确保后续快速 Load (.mldatx) 可直接使用最新包
                    outDir = source;
                    if isfolder(fullfile(source, 'slrt_build'))
                        outDir = fullfile(source, 'slrt_build');
                    end
                    for ext = {'.mldatx', '.xml', 'bio.m', 'pt.m', 'ref.m', 'ri.m', 'xcp.m', '_xcp.m'}
                        srcArt = fullfile(cache, [model.name ext{1}]);
                        if exist(srcArt, 'file')
                            copyfile(srcArt, fullfile(outDir, [model.name ext{1}]), 'f');
                        end
                    end
                    m = sg_parse_model_meta(fullfile(source, [model.name '.slx']));
                    if ~isempty(m.params), model.params = m.params; end
                    if ~isempty(m.signals), model.signals = m.signals; end
                    if ~isempty(m.signals) && ~isempty(m.params)
                        r.generated = fullfile(source, [model.name '.slx']);
                    end
                    loaded = false; r.model = model;
                case 'load_app'
                    assertIdle();
                    assert(~isempty(model), 'Inspect a model first');
                    loaded = false;
                    appDir = model.folder;
                    if exist(fullfile(model.folder, 'slrt_build', [model.name '.mldatx']), 'file') == 2
                        appDir = fullfile(model.folder, 'slrt_build');
                    end
                    addpath(model.folder);
                    for sub = {'pwm_adc_sync', 'fpga_io397', 'rs485_sfun', 'slrt_build'}
                        subDir = fullfile(model.folder, sub{1});
                        if isfolder(subDir), addpath(subDir); end
                    end
                    addpath(appDir);
                    prevLoadDir = pwd;
                    restoreLoadDir = onCleanup(@()cd(prevLoadDir));
                    cd(appDir);
                    tg = load(tg, model.name);
                    clear restoreLoadDir;
                    assert(strcmp(tg.Application, model.name), 'Application mismatch');
                    managed = []; loaded = true; r.loaded = true; r.target_app = appNow(); r.stop_time = stopTimeNow();
                case 'get_params'
                    assertReady();
                    keys = q.indices;
                    r.values = cell(1, numel(keys));
                    for i = 1:numel(keys)
                        v = getValue(model.params(keys(i)));
                        r.values{i} = reshape(double(v), 1, []);
                    end
                case 'set_param'
                    assertReady();
                    p = model.params(q.index);
                    old = getValue(p);
                    v = double(q.value(:));
                    assert(numel(v) == numel(old) && all(isfinite(v)), 'Invalid parameter size/value');
                    desired = reshape(v, size(old));
                    try
                        setValue(p, desired);
                        got = getValue(p);
                        assert(isequal(size(got), size(old)) && all(abs(double(got(:)) - v) <= 1e-9 + abs(v) * 1e-7), 'Readback mismatch');
                    catch err
                        setValue(p, old);
                        assert(isequaln(old, getValue(p)), 'Rollback verification failed');
                        rethrow(err);
                    end
                    r.value = reshape(double(got), 1, []);
                    r.verified = true;
                case 'configure_scopes'
                    assertIdle(); assertReady();
                    if isempty(q.signals), selected = {}; else, selected = cellstr(q.signals); end
                    rpmPath = q.speed; tailPath = q.tail;
                    recFiles = ~isfield(q, 'record_files') || isequal(q.record_files, true);
                    if ~isempty(rpmPath)
                        leaf = lower(regexp(rpmPath, '[^/]+$', 'match', 'once'));
                        assert(~isempty(regexp(leaf, '^(n_meas|speed_meas|rpm_meas|n_fb|speed_fb|speed_rpm|n_act|omega_rpm)$', 'once')), ...
                            'Speed safety signal must be a verified measured mechanical rpm channel');
                        assert(isscalar(getsignal(tg, rpmPath)), 'Speed must be scalar');
                    end
                    if ~isempty(tailPath), assert(isscalar(getsignal(tg, tailPath)), 'Tail must be scalar'); end
                    for j = 1:numel(selected), getsignal(tg, selected{j}); end
                    if recFiles
                        managed = sg_configure(tg, model, selected, managed);
                    else
                        % 不勾选 Speedgoat 停机存盘时清理本软件全部 SGH*.DAT File Scope，停机零等待
                        existing = getscope(tg);
                        for k = 1:numel(existing)
                            try
                                if strcmpi(char(existing(k).Type), 'File') && startsWith(upper(char(existing(k).FileName)), 'SGH')
                                    remscope(tg, existing(k).ScopeId);
                                end
                            catch
                            end
                        end
                        managed = [];
                    end
                    r.count = numel(selected);
                    r.record_files = recFiles;
                case 'set_stop_time'
                    assertIdle(); assertReady();
                    if isfield(q, 'stop_time') && isnumeric(q.stop_time) && isscalar(q.stop_time) && isfinite(q.stop_time) && q.stop_time > 0
                        tg.StopTime = max(double(q.stop_time) + 2.0, 5.0);
                    end
                    r.stop_time = stopTimeNow();
                case 'start_run'
                    assertIdle(); assertReady();
                    if isfield(q, 'stop_time') && isnumeric(q.stop_time) && isscalar(q.stop_time) && isfinite(q.stop_time) && q.stop_time > 0
                        tg.StopTime = max(double(q.stop_time) + 2.0, 5.0);
                    end
                    if ~isempty(managed), start(getscope(tg, managed)); end
                    start(tg);
                    started = tic; active = true; r.status = 'running'; r.stop_time = stopTimeNow();
                case 'stop_run'
                    if ~strcmpi(statusNow(), 'running')
                        assertReady();
                    end
                    if strcmpi(statusNow(), 'running')
                        [rpm, ~] = measure();
                        forced = isfield(q, 'confirmed') && islogical(q.confirmed) && isscalar(q.confirmed) && q.confirmed;
                        safe = isscalar(rpm) && isfinite(rpm) && abs(rpm) <= 100;
                        assert(forced || safe, 'STOP_LOCKED: CPLD active short circuit risk');
                        stop(tg);
                    end
                    r.status = statusNow();
                    assert(~strcmpi(r.status, 'running'), 'Stop not confirmed');
                    active = false;
                case 'export_run'
                    assertIdle(); assertReady();
                    allSc = getscope(tg);
                    for k = 1:numel(allSc)
                        if ~strcmpi(char(allSc(k).Type), 'File'), continue; end
                        if ~startsWith(upper(char(allSc(k).FileName)), 'SGH'), continue; end
                        try
                            stSc = strtrim(char(allSc(k).Status));
                            if any(strcmpi(stSc, {'Interrupted', 'Finished', 'Stopped'})), continue; end
                            stop(allSc(k));
                            tWait = tic;
                            while toc(tWait) < 2.0
                                stSc = strtrim(char(allSc(k).Status));
                                if any(strcmpi(stSc, {'Interrupted', 'Finished', 'Stopped'})), break; end
                                pause(0.05);
                            end
                        catch
                        end
                    end
                    r.files = sg_scope_export(tg, model, q.dir);
                case 'build_overview_cache'
                    assertIdle();
                    r.file = sg_make_overview_mat(q.dir_in, q.out_file);
                case 'shutdown'
                    assertIdle(); emit(r); return
                otherwise
                    error('Unsupported command')
            end
        catch err
            r.ok = false; r.error = err.message;
        end
        emit(r);
    end
    if active && toc(last) >= 0.015
        last = tic;
        try
            st = statusNow();
            if strcmpi(st, 'stopped')
                active = false;
                emit(struct('event', 'stopped', 't', toc(started), 'exec_t', execTimeNow()));
            else
                [speed, tail] = measure();
                values = cell(1, numel(selected));
                for k = 1:numel(selected)
                    v = double(getsignal(tg, selected{k}));
                    if isempty(v), values{k} = NaN; else, values{k} = v(1); end
                end
                emit(struct('event', 'sample', 'rpm', speed, 'tail', tail, 't', toc(started), 'exec_t', execTimeNow(), 'stop_t', stopTimeNow(), 'values', {values}));
            end
        catch err
            emit(struct('event', 'fault', 'error', err.message));
        end
    end
    if toc(beat) > 1
        beat = tic; emit(struct('event', 'alive'));
        if output.checkError(), break, end
    end
    pause(0.002);
end

    function emit(msg)
        msg.qpc_s = double(java.lang.System.nanoTime()) / 1e9;
        output.println(jsonencode(msg));
    end
    function s = statusNow()
        try
            s = char(tg.Status);
            if isempty(s), s = 'loader'; end
        catch
            s = 'loader';
        end
    end
    function a = appNow()
        try
            a = char(tg.Application);
        catch
            a = '';
        end
    end
    function st = stopTimeNow()
        try
            v = double(tg.StopTime);
            if isscalar(v) && isfinite(v) && v > 0 && v < 1e8, st = v; else, st = []; end
        catch
            st = [];
        end
    end
    function et = execTimeNow()
        try
            v = double(tg.ExecTime);
            if isscalar(v) && isfinite(v) && v >= 0, et = v; else, et = toc(started); end
        catch
            et = toc(started);
        end
    end
    function assertIdle()
        st = statusNow();
        assert(~active && ~strcmpi(st, 'running'), ['Target is running (' st ')']);
    end
    function assertReady()
        assert(loaded, 'Load application first');
        assert(strcmp(appNow(), model.name), 'Application changed');
    end
    function [n, tail] = measure()
        n = []; tail = false;
        if ~isempty(rpmPath)
            try
                n = double(getsignal(tg, rpmPath));
            catch
                n = [];
            end
        end
        if ~isempty(tailPath)
            try
                tail = isequal(double(getsignal(tg, tailPath)), 1);
            catch
                tail = false;
            end
        end
    end
    function v = getValue(p)
        pid = getparamid(tg, p.blockname, p.paramname);
        assert(isfinite(pid) && pid >= 0, 'Missing tunable parameter');
        v = getparam(tg, pid);
    end
    function setValue(p, v)
        pid = getparamid(tg, p.blockname, p.paramname);
        assert(isfinite(pid) && pid >= 0, 'Missing tunable parameter');
        setparam(tg, pid, v);
    end
end
