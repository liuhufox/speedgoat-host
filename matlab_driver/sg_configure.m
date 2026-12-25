function managed = sg_configure(tg, model, selected, managed)
% Only replace file scopes created by SpeedgoatHost (SGH*.DAT), including leftovers from prior sessions.
existing = getscope(tg);
for k = 1:numel(existing)
    try
        if strcmpi(char(existing(k).Type), 'File') && startsWith(upper(char(existing(k).FileName)), 'SGH')
            try stop(existing(k)); catch, end
            remscope(tg, existing(k).ScopeId);
        end
    catch
    end
end
managed = [];
sets = {};
if model.irq
    % Auto-detect standard (HARDWARE/FIFO/QUEUE/p1, width 71) vs legacy FT (PMSM Control/IRQ_LOG_TRANSPORT/QUEUE/p1, width 79)
    stdPath = 'HARDWARE/FIFO/QUEUE/p1';
    ftPath  = 'PMSM Control/IRQ_LOG_TRANSPORT/QUEUE/p1';
    if any(strcmp({model.signals.blkName}, stdPath) & [model.signals.sigWidth] == 71)
        path = stdPath; width = 71;
    elseif any(strcmp({model.signals.blkName}, ftPath) & [model.signals.sigWidth] == 79)
        path = ftPath; width = 79;
    else
        error('Unsupported IRQ queue path or width');
    end
    for k = 1:20:width
        sets{end+1} = arrayfun(@(i)sprintf('%s/s%d', path, i), k:min(k + 19, width), 'UniformOutput', false);
    end
end
for k = 1:20:numel(selected)
    sets{end+1} = selected(k:min(k + 19, end));
end
existing = getscope(tg);
taken = [];
for k = 1:numel(existing), taken(end+1) = existing(k).ScopeId; end
ids = setdiff(1:100, taken);
assert(numel(ids) >= numel(sets), 'Insufficient scope slots');
try
    for i = 1:numel(sets)
        indices = cellfun(@(p)getsignalid(tg, p), sets{i});
        assert(all(indices >= 0), 'Invalid signal');
        sc = addscope(tg, 'file', ids(i));
        managed(end+1) = ids(i);
        sc.DynamicFileName = 'off';
        sc.MaxWriteFileSize = 4294963200;
        sc.WriteMode = 'Lazy';
        sc.FileName = sprintf('SGH%02d.DAT', i);
        addsignal(sc, indices);
        sc.NumSamples = 65536;
        sc.Decimation = 1;
        sc.NumPrePostSamples = 0;
        sc.TriggerMode = 'FreeRun';
        sc.WriteSize = 4096;
        sc.AutoRestart = 'on';
    end
catch err
    for id = managed, remscope(tg, id); end
    rethrow(err)
end
end
