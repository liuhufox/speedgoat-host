function files = sg_scope_export(tg, model, dirOut)
if ~exist(dirOut, 'dir'), mkdir(dirOut); end
folder = tempname(tempdir); mkdir(folder);
old = pwd; cleanup = onCleanup(@()cd(old)); cd(folder);
sc = getscope(tg); files = {}; blocks = cell(1, 4);
for i = 1:numel(sc)
    if ~strcmpi(sc(i).Type, 'File'), continue, end
    file = sc(i).FileName;
    if ~startsWith(upper(file), 'SGH'), continue, end
    [~, name, ext] = fileparts(file);
    SimulinkRealTime.copyFileToHost(tg, file);
    data = SimulinkRealTime.utils.getFileScopeData([name ext]);
    files{end+1} = fullfile(dirOut, sprintf('scope%02d.mat', sc(i).ScopeId));
    save(files{end}, 'data', '-v7.3');
    if model.irq && ~isempty(regexp(name, '^SGH0[1-4]$', 'once'))
        blocks{str2double(name(end))} = data;
    end
end
if model.irq
    assert(~any(cellfun(@isempty, blocks)), 'Missing IRQ scope');
    [packet, frames, slot, header, time_s] = sg_unpack_irq(blocks);
    isStd = isfield(model, 'irqKind') && strcmp(model.irqKind, 'std');
    if isStd
        tail = 'irq_tail.bin';
        schemaFn = 'mpcc_irq_log_schema';
        readTailFn = 'mpcc_irq_log_read_tail_file';
        unpackFn = 'mpcc_irq_log_unpack';
    else
        tail = 'mpcc_ft_irq_tail.bin';
        schemaFn = 'mpcc_ft_irq_log_schema';
        readTailFn = 'mpcc_ft_irq_log_read_tail_file';
        unpackFn = 'mpcc_ft_irq_log_unpack';
    end
    tailDownloaded = false; irqTail = [];
    try
        SimulinkRealTime.copyFileToHost(tg, tail);
        copyfile(tail, dirOut); tailDownloaded = true;
    catch err
        warning('%s', err.message);
    end
    syncDir = fullfile(model.folder, 'pwm_adc_sync');
    if exist(fullfile(syncDir, [readTailFn '.m']), 'file') && tailDownloaded
        addpath(syncDir);
        try
            irqTail = feval(readTailFn, fullfile(dirOut, tail));
        catch err
            warning('IRQ tail read fallback: %s', err.message);
        end
    end
    files{end+1} = fullfile(dirOut, 'irq_10k.mat');
    save(files{end}, 'packet', 'frames', 'slot', 'header', 'time_s', 'tailDownloaded', 'irqTail', '-v7.3');
end
try
    auxDir = fullfile(dirOut, '附属文件');
    if ~exist(auxDir, 'dir'), mkdir(auxDir); end
    ovFile = fullfile(auxDir, 'overview_sg.mat');
    sg_make_overview_mat(dirOut, ovFile);
    files{end+1} = ovFile;
catch err
    warning('Overview MAT v6 cache skipped: %s', err.message);
end
end
